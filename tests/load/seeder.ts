// Populates a clean Gotion deployment with the planned reference workspace through the API gateway.
import { IN_FLIGHT, type SessionTiming } from '../../client/web/src/session.ts';
import { openCollaborator } from './collaborator.ts';
import { GotionClient, poll } from './http.ts';
import { buildPageOperations, type DatasetCounts, type DatasetPlan, type MemberRole, type PagePlan } from './plan.ts';
import { editingShard } from './prng.ts';

export type SeededMember = {
  readonly index: number;
  readonly userId: string;
  readonly email: string;
  readonly password: string;
  readonly role: MemberRole;
};

export type SeededPage = {
  readonly index: number;
  readonly pageId: string;
  readonly parentId: string | null;
  readonly depth: number;
  readonly title: string;
  readonly blocks: number;
  readonly hot: boolean;
  readonly shard: number;
};

export type DatasetManifest = {
  readonly version: 1;
  readonly seed: string;
  readonly url: string;
  readonly createdAt: string;
  readonly elapsedMs: number;
  readonly workspace: {
    readonly id: string;
    readonly name: string;
    readonly rootPageId: string;
  };
  readonly counts: DatasetCounts & {
    readonly operationsSent: number;
    readonly operationsPerSecond: number;
  };
  readonly members: readonly SeededMember[];
  readonly hotPages: readonly SeededPage[];
  readonly pages: readonly SeededPage[];
};

export type SeedProgress = {
  readonly phase: 'members' | 'workspace' | 'invitations' | 'pages';
  readonly done: number;
  readonly total: number;
  readonly blocksDone: number;
  readonly blocksTotal: number;
  readonly elapsedMs: number;
};

export type SeedOptions = {
  readonly url: string;
  /** Public origin of the gateway, when `url` reaches it at another address, such as a NodePort. */
  readonly origin?: string;
  readonly plan: DatasetPlan;
  /** Concurrent page sessions while populating each tree level. */
  readonly concurrency?: number;
  /** Concurrent register/sign-in requests (Account bounds Argon2id derivations to 2 at a time). */
  readonly authConcurrency?: number;
  /** Concurrent invite + accept pairs when onboarding workspace members. */
  readonly inviteConcurrency?: number;
  /** Operations pipelined per page session. */
  readonly inFlight?: number;
  readonly pageTimeoutMs?: number;
  readonly readyTimeoutMs?: number;
  readonly timing?: SessionTiming;
  readonly onProgress?: (progress: SeedProgress) => void;
  readonly signal?: AbortSignal;
};

export type SeedResult = {
  readonly manifest: DatasetManifest;
  /** Sign-in cookies keyed by member email, ready to reuse without signing in again. */
  readonly cookies: Map<string, string>;
};

async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number, signal: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const poolController = new AbortController();
  const poolSignal = signal ? AbortSignal.any([signal, poolController.signal]) : poolController.signal;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  let failed = false;
  let firstError: unknown;

  const next = async (): Promise<void> => {
    for (;;) {
      if (failed || poolSignal.aborted) {
        return;
      }
      const index = cursor++;
      if (index >= items.length) {
        return;
      }
      try {
        await worker(items[index]!, index, poolSignal);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
          poolController.abort(err);
        }
        return;
      }
    }
  };

  await Promise.allSettled(Array.from({ length: limit }, () => next()));
  if (failed) {
    throw firstError;
  }
  signal?.throwIfAborted();
}

/** Populates a clean deployment from `options.plan` through Account, Membership and Editing via the gateway. */
export async function seedDataset(options: SeedOptions): Promise<SeedResult> {
  const { plan } = options;
  const concurrency = options.concurrency ?? 8;
  const authConcurrency = options.authConcurrency ?? 2;
  const inviteConcurrency = options.inviteConcurrency ?? 4;
  const inFlight = options.inFlight ?? IN_FLIGHT;
  const pageTimeoutMs = options.pageTimeoutMs ?? 120_000;
  const readyTimeoutMs = options.readyTimeoutMs ?? 60_000;
  const client = new GotionClient({ baseUrl: options.url, origin: options.origin });
  const startedAt = performance.now();

  const report = (phase: SeedProgress['phase'], done: number, total: number, blocksDone = 0) => {
    options.onProgress?.({
      phase,
      done,
      total,
      blocksDone,
      blocksTotal: plan.counts.blocks,
      elapsedMs: Math.round(performance.now() - startedAt),
    });
  };

  // 1. Register and sign in every member of the planned workspace.
  const members: SeededMember[] = new Array(plan.members.length);
  const cookies = new Map<string, string>();
  let membersDone = 0;
  await runPool(
    plan.members,
    authConcurrency,
    async (member, _index, poolSignal) => {
      const { userId } = await client.register(member.email, member.password, poolSignal);
      const { cookie } = await client.signIn(member.email, member.password, poolSignal);
      members[member.index] = {
        index: member.index,
        userId,
        email: member.email,
        password: member.password,
        role: member.role,
      };
      cookies.set(member.email, cookie);
      report('members', ++membersDone, plan.members.length);
    },
    options.signal,
  );

  // 2. Member 0 creates the reference workspace and becomes its Admin once Workspace Created reaches Membership.
  const admin = members[0]!;
  const adminCookie = cookies.get(admin.email)!;
  const { workspaceId } = await client.createWorkspace(adminCookie, plan.workspaceName, options.signal);
  report('workspace', 1, 3);

  await poll(
    'workspace admin membership',
    async () => {
      const list = await client.listMembers(adminCookie, workspaceId, options.signal);
      return list?.some((m) => m.userId === admin.userId && m.role === 'Admin') ? true : undefined;
    },
    { timeoutMs: readyTimeoutMs, signal: options.signal },
  );
  report('workspace', 2, 3);

  const rootPageId = await poll(
    'workspace root page',
    async () => {
      const tree = await client.getPageTree(adminCookie, workspaceId, options.signal);
      return tree?.find((entry) => entry.parentId === undefined)?.pageId;
    },
    { timeoutMs: readyTimeoutMs, signal: options.signal },
  );
  report('workspace', 3, 3);

  // 3. Onboard the remaining members: Admin invites by email, each invitee accepts.
  const invitees = members.slice(1);
  let invitedDone = 0;
  await runPool(
    invitees,
    inviteConcurrency,
    async (member, _index, poolSignal) => {
      const memberCookie = cookies.get(member.email)!;
      await client.inviteMember(adminCookie, workspaceId, member.email, member.role, poolSignal);
      await client.acceptInvitation(memberCookie, workspaceId, member.userId, poolSignal);
      report('invitations', ++invitedDone, invitees.length);
    },
    options.signal,
  );

  if (invitees.length > 0) {
    await poll(
      `all ${members.length} workspace members`,
      async () => {
        const list = await client.listMembers(adminCookie, workspaceId, options.signal);
        return list !== undefined && list.length === members.length ? true : undefined;
      },
      { timeoutMs: readyTimeoutMs, signal: options.signal },
    );
    // Wait until Editing authorizes every invited member on this workspace while the page tree has only the root page.
    await runPool(
      invitees,
      inviteConcurrency,
      async (member, _index, poolSignal) => {
        const memberCookie = cookies.get(member.email)!;
        await poll(
          `Editing access for ${member.email}`,
          async () => {
            const tree = await client.getPageTree(memberCookie, workspaceId, poolSignal);
            return tree?.some((entry) => entry.pageId === rootPageId) ? true : undefined;
          },
          { timeoutMs: readyTimeoutMs, signal: poolSignal },
        );
      },
      options.signal,
    );
  }

  // Set root page metadata before page seeding so Editing's role lookup for Admin is warm.
  const rootPlan = plan.pages[0]!;
  await client.setPageMetadata(
    adminCookie,
    rootPageId,
    { title: rootPlan.title, ...(rootPlan.icon !== undefined && { icon: rootPlan.icon }) },
    options.signal,
  );

  // 4. Populate pages level-by-level: every child sub-page exists in Editing as soon as its parent's pageBlock is acked.
  const resolvePageId = (page: PagePlan): string => (page.index === 0 ? rootPageId : page.pageId!);
  let pagesDone = 0;
  let blocksDone = 0;
  let operationsSent = 0;

  const seedPage = async (page: PagePlan, poolSignal: AbortSignal): Promise<void> => {
    const pageId = resolvePageId(page);
    const collaborator = await openCollaborator({
      url: client.sessionUrl(pageId),
      connect: (url) => client.openWebSocket(adminCookie, pageId, url),
      inFlight,
      timing: options.timing,
      joinTimeoutMs: pageTimeoutMs,
      signal: poolSignal,
    });
    let completed = false;
    try {
      const operations = buildPageOperations(page, collaborator.replicaId, plan.seed, collaborator.replica.counter + 1);
      const metadataTask =
        page.index === 0
          ? Promise.resolve()
          : client.setPageMetadata(
              adminCookie,
              pageId,
              { title: page.title, ...(page.icon !== undefined && { icon: page.icon }) },
              poolSignal,
            );
      const contentTask = (async () => {
        if (operations.length > 0) {
          collaborator.submit(operations);
          await collaborator.drain(pageTimeoutMs, poolSignal);
        }
        if (collaborator.refusedCount > 0 || collaborator.droppedCount > 0 || collaborator.acked.length !== operations.length) {
          throw new Error(
            `page ${page.index} (${pageId}) did not persist all seeded operations: expected ${operations.length} acks, got ${collaborator.acked.length} (refused=${collaborator.refusedCount}, dropped=${collaborator.droppedCount})`,
          );
        }
      })();
      await Promise.all([contentTask, metadataTask]);
      operationsSent += operations.length;
      completed = true;
    } finally {
      if (completed && !poolSignal.aborted) {
        await collaborator.leave();
      } else {
        await collaborator.abort();
      }
    }
    pagesDone++;
    blocksDone += page.totalBlocks;
    report('pages', pagesDone, plan.pages.length, blocksDone);
  };

  for (const level of plan.levels) {
    await runPool(
      level,
      concurrency,
      async (pageIndex, _index, poolSignal) => {
        await seedPage(plan.pages[pageIndex]!, poolSignal);
      },
      options.signal,
    );
  }

  const elapsedMs = Math.round(performance.now() - startedAt);
  const seededPages: SeededPage[] = plan.pages.map((page) => {
    const pageId = resolvePageId(page);
    const parentId = page.parentIndex === null ? null : resolvePageId(plan.pages[page.parentIndex]!);
    return {
      index: page.index,
      pageId,
      parentId,
      depth: page.depth,
      title: page.title,
      blocks: page.totalBlocks,
      hot: page.hot,
      shard: editingShard(pageId, plan.counts.shards),
    };
  });
  const hotPages = plan.hotPageIndices.map((index) => seededPages[index]!);

  const manifest: DatasetManifest = {
    version: 1,
    seed: plan.seed,
    url: client.baseUrl,
    createdAt: new Date().toISOString(),
    elapsedMs,
    workspace: {
      id: workspaceId,
      name: plan.workspaceName,
      rootPageId,
    },
    counts: {
      ...plan.counts,
      operationsSent,
      operationsPerSecond: elapsedMs > 0 ? Math.round((operationsSent / (elapsedMs / 1000)) * 10) / 10 : 0,
    },
    members,
    hotPages,
    pages: seededPages,
  };

  return { manifest, cookies };
}
