import type { Id, Operation, PageId, ReplicaId, Seq } from '../domain/document.ts';
import { PageError, type Page, type WorkspaceId } from '../domain/page.ts';
import { Compaction, MAX_JOINED_TEXT, PageBlockTree, PageBlockTreeError, type BlockDeleted, type BlockEvent } from '../domain/page-block-tree.ts';
import { buildsOn, sameOperation, type RealTimeEditingSession } from '../domain/session.ts';
import { RolesUnavailableError, type Access, type AccessLookupService, type UserId } from './access.ts';
import type { PageRepository } from './page-repository.ts';
import type { PagePublisher } from './root-page.ts';
import { LogExtendedError, PageLog, SubPageTakenError, type Collaborators, type LoggedOperation, type SessionLog, type Snapshot, type SnapshotStore } from './session-log.ts';
import { createSubPage, deleteSubPage } from './sub-page.ts';
import { checkNewSubPage } from './submit-edit.ts';

/** Why an operation is refused: it breaks a rule of the Page Block Tree or of the session, or the role of its author may not change the content. */
export type RefusalReason = 'invalid' | 'forbidden';

/**
 * Why the session ends for a connection: a message out of the protocol, a page the user may not
 * read, or no longer may, a newer connection of the same replica, a session that cannot go on
 * here for now, or one closed because its page was deleted, which the connection tells with
 * Session Closed.
 */
export type CloseReason = 'malformed' | 'forbidden' | 'replaced' | 'unavailable' | 'deleted';

/** The connection of one replica to the session of its page, on which the session answers it. */
export interface Connection {
  /** Whether the connection is still open: a join whose connection closed meanwhile takes no replica over. */
  readonly open: boolean;
  /**
   * Join session succeeded: the number of the replica and the last `seq` of the page, with the
   * operations that rebuild the page up to it on a first join (`snapshot`), those of the last
   * snapshot of the page then those of the log after it, or those after the `seq` of a rejoin, which
   * the replica missed and gets as relays (`missed`).
   */
  joined(replica: ReplicaId, seq: Seq, snapshot: readonly Operation[] | undefined, missed: readonly LoggedOperation[]): void;
  /** An operation of the replica is in the session log at `seq`. */
  ack(id: Id, seq: Seq): void;
  /** An operation in the session log at `seq`, of another replica or of this one after a rejoin. */
  relayed(seq: Seq, operation: Operation): void;
  /** Operations of the replica that reached neither the log nor another replica: one, and those of the replica waiting in the queue that build on it. */
  refused(ids: readonly Id[], reason: RefusalReason): void;
  /** The presence: the users who have the page open, whole, each once. */
  presence(collaborators: readonly UserId[]): void;
  /** The page tree of the workspace of the page changed, or may have changed unseen: the client reads it again. */
  treeChanged(): void;
  /** Ends the session for this connection. */
  close(reason: CloseReason): void;
}

/** The numbers Editing gave to the replicas of each page, with the user it gave each one to. */
export interface ReplicaRegistry {
  /** Gives a new replica of `page` the next number of the page, recorded with `user`. */
  add(page: PageId, user: UserId): Promise<ReplicaId>;
  /** The user `replica` of `page` was given to, if it was given. */
  userOf(page: PageId, replica: ReplicaId): Promise<UserId | undefined>;
}

/** A replica that joins again: its number and the last `seq` it holds. */
export type Rejoin = { readonly replica: ReplicaId; readonly seq: Seq };

/** A replica that joined the session of a page, on its connection. */
export type Participant = {
  /** Submit edit: resolves once the operation is queued in the session of the page, in the order of the calls. */
  submit(operation: Operation): Promise<void>;
  /** Leave session, after the operations already submitted: resolves once the replica has left. */
  leave(): Promise<void>;
  /** The connection closed: the replica leaves at once, ahead of its operations still waiting, which then go nowhere. */
  gone(): void;
};

/** Publishes the events of the sessions to the other contexts. */
export interface SessionPublisher extends PagePublisher {
  /** Takes Block Deleted once its operation is in the session log; nothing waits for it to be published. */
  blockDeleted(event: BlockDeleted): void;
}

export type SessionPorts = {
  pages: PageRepository;
  access: AccessLookupService;
  log: SessionLog;
  replicas: ReplicaRegistry;
  publisher: SessionPublisher;
  /** Learns of a failure that discarded a session or failed a join, or of a sub-page not deleted. */
  failed: (error: unknown) => void;
  /** Takes the seconds the replay of the log of a page took when its session opened. */
  replayed: (seconds: number) => void;
  /** The operations that may wait in the queue of a page: the next one closes its connection as unavailable. */
  maxWaiting: number;
  snapshots: SnapshotStore;
  /** The operations a page appends between two of its snapshots. */
  snapshotEvery: number;
  /** How many instances of Editing share the pages, and the ordinal of this one among them. */
  instances: number;
  ordinal: number;
};

/** The instance of Editing whose page `page` is among `instances`: the 32-bit FNV-1a hash of its id in lower case, modulo their number, as the gateway computes it. */
export function instanceOf(page: PageId, instances: number): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(page.toLowerCase())) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return hash % instances;
}

/** The state of one page whose session this instance of Editing holds. */
class OpenPage implements Collaborators {
  readonly page: Page;
  readonly session: RealTimeEditingSession;
  readonly connections = new Map<ReplicaId, Connection>();
  tree: PageBlockTree;
  log: PageLog | undefined;
  /** The `seq` of the last snapshot of the page, and the operations of the log after it, in their order. */
  snapshotSeq: Seq = 0;
  unsnapshotted: Operation[] = [];
  /** The `seq` from which the sub-pages being deleted were deleted in the log, once per deletion under way: no snapshot reaches the first. */
  deleting: Seq[] = [];
  /** The commands of the page, one at a time: each runs once the one before it has finished. */
  queue: Promise<void> = Promise.resolve();
  /** The commands queued that have not started yet. */
  queued = 0;
  /** The page is leaving memory: its snapshot is being written, then a command in its queue takes it out. One at a time, or each would wait for the other. */
  leaving: Promise<void> | undefined;
  /** The page was left again while it was leaving, perhaps after operations the snapshot under way does not hold: it leaves once more after that. */
  leftAgain = false;
  /** The deletions of sub-pages that the last replay started. */
  repairs: Promise<void> = Promise.resolve();
  waiting = 0;
  discarded = false;

  constructor(page: Page) {
    this.page = page;
    this.session = page.openSession();
    this.tree = new PageBlockTree(page.id);
  }

  ack(_page: PageId, id: Id, seq: Seq): void {
    this.connections.get(id.replica)?.ack(id, seq);
  }
}

/** A Join session under way, from before it reads the role of its user until it has its replica or is closed. */
type Joining = {
  readonly user: UserId;
  readonly page: PageId;
  /** Known once the page is read. */
  workspace?: WorkspaceId;
  /** The role or the page it read may be gone since: a revocation of its user in its workspace, the deletion of its page, or one of them that may have been missed, came meanwhile. */
  stale: boolean;
};

/** A connection of a session held here, with its page and the replica it joined with. */
type Joined = readonly [open: OpenPage, replica: ReplicaId, connection: Connection];

/** `promise`, or a rejection if it does not settle within `ms` milliseconds. */
function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Says whether the access a lookup of the roles gives is at least `needed`, or `unavailable` when the role could not be told. */
async function allows(lookup: Promise<Access | undefined>, needed: Access): Promise<boolean | 'unavailable'> {
  try {
    const access = await lookup;
    return access === needed || access === 'change';
  } catch (err) {
    if (err instanceof RolesUnavailableError) return 'unavailable';
    throw err;
  }
}

/**
 * The Real-time Editing Sessions this instance of Editing holds, and their commands: Join session,
 * Submit edit and Leave session. Each page takes its commands one at a time, so every operation is
 * checked on a Page Block Tree that holds every operation accepted before it, and appended at the
 * next `seq`; only then, and once the sub-page of a page block it inserts exists, is it
 * acknowledged to its author and relayed to the other replicas, and the sub-pages of the page blocks
 * it deletes deleted.
 *
 * An append that fails leaves the tree with an operation the log does not have. When another page
 * block already holds its sub-page, the tree is rebuilt from the log and the operation refused;
 * any other failure, another instance that extended the log or a sub-page that cannot be created
 * included, discards the session and closes its connections as unavailable, and the replicas join
 * again later. The replay of the log at the next join creates the sub-pages still missing.
 */
export class EditingSessions {
  readonly #ports: SessionPorts;
  /** The pages whose session this instance holds: a page leaves once nobody has it open and its snapshot holds its whole log. */
  readonly #open = new Map<PageId, OpenPage>();
  readonly #joining = new Set<Joining>();
  /** The snapshots being written, the last one of each page: those of a page are written one at a time, also across sessions that a failure discarded. */
  readonly #snapshots = new Map<PageId, Promise<void>>();
  #closed = false;
  /** The replay at start: a join waits for it, so it finds every page repaired. */
  #started: Promise<unknown> = Promise.resolve();

  constructor(ports: SessionPorts) {
    this.#ports = ports;
  }

  /** Stops trying again the deletions of sub-pages that failed, when Editing stops. */
  close(): void {
    this.#closed = true;
  }

  /**
   * The replay at start: every page of this instance whose session log goes past its last snapshot,
   * as when Editing stopped while it was edited, or while sub-pages of its were being deleted, is
   * replayed from that snapshot, which then takes the rest of its
   * log, and the sub-pages its page blocks miss, or still hold once deleted, are created and
   * deleted. Resolves once every page is replayed and its sub-pages created and deleted, which
   * needs Kafka; a page that cannot be read, or whose replay fails, is left to its next join. The
   * joins wait for it.
   */
  replay(): Promise<void> {
    const replayed = this.#replayPages();
    this.#started = replayed.catch(() => {});
    return replayed;
  }

  async #replayPages(): Promise<void> {
    for (const id of await this.#ports.snapshots.behind()) {
      // The page of another instance is replayed by that one.
      if (instanceOf(id, this.#ports.instances) !== this.#ports.ordinal) continue;
      let page: Page | undefined;
      try {
        page = await this.#ports.pages.get(id);
      } catch (err) {
        this.#ports.failed(err);
        continue;
      }
      // A deleted page is not opened again, whatever rows of it are still there.
      if (!page) continue;
      const open = this.#opened(page);
      // The replay runs in the queue of the page; the deletions it starts, which wait for Kafka, end before the page leaves.
      await this.#enqueue(open, async () => {});
      await open.repairs;
      await this.#left(open);
    }
  }

  /**
   * Join session: the user joins the session of the page with a new replica, or with the replica of
   * `rejoin` if Editing gave it to the same user for this page and it holds no `seq` past the log.
   * The connection gets the answer, or is closed: `unavailable` when the page belongs to another
   * instance or the role could not be told, `forbidden` when the page does not exist or the user
   * may not read it. Resolves with the participant, or undefined once the connection is closed.
   */
  async join(connection: Connection, user: UserId, pageId: PageId, rejoin: Rejoin | undefined): Promise<Participant | undefined> {
    if (instanceOf(pageId, this.#ports.instances) !== this.#ports.ordinal) {
      connection.close('unavailable');
      return undefined;
    }
    await this.#started;
    // Under way before the page and the role are read, so that a deletion or a revocation committed after the read began finds it.
    const joining: Joining = { user, page: pageId, stale: false };
    this.#joining.add(joining);
    try {
      const page = await this.#ports.pages.get(pageId);
      if (!page) {
        connection.close('forbidden');
        return undefined;
      }
      joining.workspace = page.workspace;
      const readable = await allows(this.#ports.access.access(user, page.workspace), 'read');
      if (readable !== true) {
        connection.close(readable === 'unavailable' ? 'unavailable' : 'forbidden');
        return undefined;
      }
      // The page may be gone, and its session would open again: the client joins again, and reads the page anew.
      if (joining.stale) {
        connection.close('unavailable');
        return undefined;
      }
      const open = this.#opened(page);
      const { promise, resolve } = Promise.withResolvers<Participant | undefined>();
      void this.#enqueue(open, async () => {
        // A join that fails leaves the connection with no participant, and perhaps the page with nobody.
        try {
          resolve(await this.#join(open, connection, user, rejoin, joining));
        } finally {
          resolve(undefined);
          void this.#left(open);
        }
      });
      return await promise;
    } finally {
      this.#joining.delete(joining);
    }
  }

  /**
   * Leave session, by the policy on a member who lost the access to `workspace`, or on its deleted
   * membership when `user` is undefined: their replicas leave the sessions of its pages here at once,
   * and their connections close as forbidden. A Join session of theirs under way takes no replica.
   * Called once the copy of the roles no longer gives the access, so a join that reads the role later
   * is refused.
   */
  revoke(workspace: WorkspaceId, user?: UserId): void {
    for (const joining of this.#joining) if (joining.workspace === workspace && (user === undefined || joining.user === user)) joining.stale = true;
    this.#exit(this.#connections((open, replica) => open.session.workspace === workspace && (user === undefined || open.session.collaborator(replica) === user)), 'forbidden');
  }

  /**
   * Close session, by the policy on Page Deleted: the session of the page closes here, if this
   * instance holds it, and each of its replicas gets Session Closed; none of their operations still
   * in its queue runs. A Join session of the page under way takes no replica.
   */
  pageDeleted(page: PageId): void {
    for (const joining of this.#joining) if (joining.page === page) joining.stale = true;
    const open = this.#open.get(page);
    if (!open) return;
    open.session.close();
    open.discarded = true;
    this.#open.delete(page);
    for (const connection of open.connections.values()) connection.close('deleted');
    open.connections.clear();
  }

  /**
   * Tells every connection of the sessions held here of a page of `workspace` that its page tree
   * changed, or every connection when `workspace` is undefined, for when changes may have been
   * missed. It goes through no log: the page tree is not content of the page.
   */
  treeChanged(workspace?: WorkspaceId): void {
    for (const [, , connection] of this.#connections((open) => workspace === undefined || open.session.workspace === workspace)) connection.treeChanged();
  }

  /**
   * Asks again whether each user with a page open here may still read it, and whether each page held
   * here still exists, for when revocations or deletions may have been missed: those who may not
   * leave as on a revocation, those whose role cannot be told are closed as unavailable and join
   * again later, the session of a page that no longer exists closes as on its deletion, and every
   * Join session under way takes no replica. An answer counts only for the connections open when its
   * question was asked: one opened since then had its own role read. A role or a page that does not
   * come back within `deadline` milliseconds counts as one that cannot be told.
   */
  async recheck(deadline: number): Promise<void> {
    for (const joining of this.#joining) joining.stale = true;
    const held = [...this.#open.values()];
    const asked = new Map<string, { workspace: WorkspaceId; user: UserId; connections: Joined[] }>();
    for (const joined of this.#connections(() => true)) {
      const [open, replica] = joined;
      const { workspace } = open.session;
      const user = open.session.collaborator(replica)!;
      const key = `${workspace} ${user}`;
      if (!asked.has(key)) asked.set(key, { workspace, user, connections: [] });
      asked.get(key)!.connections.push(joined);
    }
    await Promise.all([
      ...[...asked.values()].map(async ({ workspace, user, connections }) => {
        const readable = await within(deadline, allows(this.#ports.access.access(user, workspace), 'read')).catch((err: unknown) => {
          this.#ports.failed(err);
          return 'unavailable' as const;
        });
        if (readable !== true) this.#exit(connections, readable === 'unavailable' ? 'unavailable' : 'forbidden');
      }),
      ...held.map(async (open) => {
        const { page } = open.session;
        const exists = await within(deadline, this.#ports.pages.get(page)).then(Boolean, (err: unknown) => err);
        if (exists === true || this.#open.get(page) !== open) return;
        // A page that cannot be read may be gone: its collaborators join again, and the join reads the page anew.
        if (exists === false) this.pageDeleted(page);
        else this.#discard(open, exists);
      }),
    ]);
  }

  /** The connections of the sessions held here that `chosen` picks, each with its page and its replica. */
  #connections(chosen: (open: OpenPage, replica: ReplicaId) => boolean): Joined[] {
    const found: Joined[] = [];
    for (const open of this.#open.values()) for (const [replica, connection] of open.connections) if (chosen(open, replica)) found.push([open, replica, connection]);
    return found;
  }

  /** The replicas of `connections` still on them leave their sessions here, closed for `reason`; the others of each page get the presence once. */
  #exit(connections: readonly Joined[], reason: CloseReason): void {
    const before = new Map<OpenPage, UserId[]>();
    for (const [open, replica, connection] of connections) {
      if (open.connections.get(replica) !== connection) continue;
      if (!before.has(open)) before.set(open, open.session.presence());
      open.connections.delete(replica);
      open.session.leave(replica);
      connection.close(reason);
    }
    for (const [open, present] of before) {
      this.#present(open, present);
      void this.#left(open);
    }
  }

  /** The session of a page, opened by the first join: it replays the log of the page before any other command of it. */
  #opened(page: Page): OpenPage {
    let open = this.#open.get(page.id);
    if (!open) {
      const opened = new OpenPage(page);
      this.#open.set(page.id, opened);
      void this.#enqueue(opened, async () => {
        const start = performance.now();
        opened.log = await PageLog.open(page.id, this.#ports.log, opened);
        await this.#replay(opened);
        this.#ports.replayed((performance.now() - start) / 1000);
      });
      open = opened;
    }
    return open;
  }

  /**
   * Rebuilds the tree of the page from its last snapshot and the operations of its log after it, up
   * to the `seq` this instance has reached, with the last counter of each replica; then creates the
   * sub-page of any page block that has none, which a failure or a stop between the append of the
   * page block and the creation of its sub-page left out, and deletes, outside the queue, the
   * sub-page of any page block deleted since, which a failure or a stop after the append of the
   * deletion may have left.
   */
  async #replay(open: OpenPage): Promise<void> {
    const { page } = open.session;
    // A snapshot still being written goes first, so the replay starts from it.
    await this.#snapshots.get(page);
    const snapshot = (await this.#ports.snapshots.last(page)) ?? { seq: 0, operations: [] };
    // Another instance has extended the log since this one read its seq, so this session is stale.
    if (snapshot.seq > open.log!.seq) throw new LogExtendedError(page, open.log!.seq + 1);
    const tree = PageBlockTree.restore(page, snapshot.operations);
    for (const operation of snapshot.operations) open.session.record(operation);
    const unsnapshotted: Operation[] = [];
    for (const { seq, operation } of await this.#ports.log.after(page, snapshot.seq)) {
      if (seq > open.log!.seq) break;
      tree.apply(operation);
      open.session.record(operation);
      unsnapshotted.push(operation);
    }
    open.tree = tree;
    open.snapshotSeq = snapshot.seq;
    open.unsnapshotted = unsnapshotted;
    // ponytail: one lookup per page block, deleted ones included, each time a page opens; one query of the sub-pages of the page, on an index of the parent, if pages come to hold many page blocks.
    for (const { subPage } of tree.pageBlocks()) await createSubPage(this.#ports.pages, open.page, subPage);
    // The log does not tell from which seq each was deleted: no snapshot goes further until they are gone.
    open.repairs = this.#deleteSubPages(
      open,
      snapshot.seq + 1,
      Array.from(tree.deletedPageBlocks(), ({ subPage }) => subPage),
    );
  }

  async #join(open: OpenPage, connection: Connection, user: UserId, rejoin: Rejoin | undefined, joining: Joining): Promise<Participant | undefined> {
    if (open.session.closed) {
      connection.close('deleted');
      return undefined;
    }
    if (open.discarded) {
      connection.close('unavailable');
      return undefined;
    }
    const { page } = open.session;
    const seq = open.log!.seq;
    // The page may have been deleted while the log was read, or the role revoked after it was read: the client joins again, and its role is read anew.
    const over = () => {
      if (!connection.open) return true;
      if (open.session.closed) connection.close('deleted');
      else if (joining.stale) connection.close('unavailable');
      return !connection.open;
    };
    let resumed: boolean;
    let replica: ReplicaId;
    let snapshot: Snapshot | undefined;
    let logged: LoggedOperation[];
    try {
      resumed = rejoin !== undefined && rejoin.seq <= seq && (await this.#ports.replicas.userOf(page, rejoin.replica)) === user;
      // A first join starts from the last snapshot, whose operations keep each deletion with what it deleted, as the log does.
      snapshot = resumed ? undefined : ((await this.#ports.snapshots.last(page)) ?? { seq: 0, operations: [] });
      logged = await this.#ports.log.after(page, resumed ? rejoin!.seq : snapshot!.seq);
      // The snapshot or the log goes past the seq of this instance: another instance has extended the log, so this session is stale.
      if (Math.max(snapshot?.seq ?? 0, logged.at(-1)?.seq ?? 0) > seq) throw new LogExtendedError(page, seq + 1);
      // No new number for a join that ends here; one already being given can still outlive the deletion of the page.
      if (over()) return undefined;
      replica = resumed ? rejoin!.replica : await this.#ports.replicas.add(page, user);
    } catch (err) {
      connection.close('unavailable');
      if (err instanceof LogExtendedError) this.#discard(open, err);
      else this.#ports.failed(err);
      return undefined;
    }
    if (over()) return undefined;
    const present = open.session.presence();
    open.connections.get(replica)?.close('replaced');
    open.connections.set(replica, connection);
    open.session.join(replica, user);
    // A first join gets the operations as its snapshot, a resumed one as relays.
    connection.joined(replica, seq, snapshot && [...snapshot.operations, ...logged.map((entry) => entry.operation)], resumed ? logged : []);
    this.#present(open, present, connection);
    return this.#participant(open, connection, replica, user);
  }

  #participant(open: OpenPage, connection: Connection, replica: ReplicaId, user: UserId): Participant {
    // The operations of the replica waiting in the queue of the page, and those of them already refused with an operation they build on.
    const queued: Operation[] = [];
    const dropped = new Set<Operation>();
    const refuse = (operation: Operation, reason: RefusalReason) => {
      const refused = [operation];
      for (const later of queued) {
        if (!buildsOn(later, refused)) continue;
        refused.push(later);
        dropped.add(later);
      }
      connection.refused(
        refused.map((each) => each.id),
        reason,
      );
    };
    return {
      submit: async (operation) => {
        // The role is asked outside the queue of the page, so a slow Membership holds up only this replica; its answer counts once the operation is known to be a new one.
        const allowed = await allows(this.#ports.access.access(user, open.session.workspace), 'change');
        if (open.waiting >= this.#ports.maxWaiting) return connection.close('unavailable');
        open.waiting++;
        queued.push(operation);
        void this.#enqueue(open, async () => {
          open.waiting--;
          queued.shift();
          // Refused with an operation it builds on: its counters are used all the same, as those of any refused operation, while the replica is still in the session.
          if (dropped.delete(operation)) {
            if (!open.discarded && open.connections.get(replica) === connection && open.session.follows(replica, operation)) open.session.record(operation);
            return;
          }
          await this.#submit(open, connection, replica, operation, allowed, refuse);
        });
      },
      leave: () => this.#enqueue(open, async () => this.#gone(open, replica, connection)),
      gone: () => this.#gone(open, replica, connection),
    };
  }

  async #submit(
    open: OpenPage,
    connection: Connection,
    replica: ReplicaId,
    operation: Operation,
    allowed: boolean | 'unavailable',
    refuse: (operation: Operation, reason: RefusalReason) => void,
  ): Promise<void> {
    // A replica that left, or that a newer connection took over, is no longer in the session.
    if (open.discarded || open.connections.get(replica) !== connection) return;
    const { session } = open;
    if (!session.follows(replica, operation)) {
      // Submitted again after a reconnect: acknowledged again, without checking it again, if the log has the same operation.
      const logged = await this.#ports.log.find(session.page, operation.id);
      if (!logged) return refuse(operation, 'invalid');
      // Out of the protocol: the replica leaves at once, so none of its operations queued after this one runs.
      if (!sameOperation(logged.operation, operation)) return this.#end(open, replica, connection, 'malformed');
      return connection.ack(operation.id, logged.seq);
    }
    // The role could not be told: the replica leaves at once and submits the operation again once it joins again, so its counter is not recorded.
    if (allowed === 'unavailable') return this.#end(open, replica, connection, 'unavailable');
    if (!allowed) {
      session.record(operation);
      return refuse(operation, 'forbidden');
    }
    const subPage = await checkNewSubPage(this.#ports.pages, operation).then(
      () => 'new' as const,
      (err: unknown) => {
        if (err instanceof PageBlockTreeError) return 'taken' as const;
        throw err;
      },
    );
    // The replica may have left while the pages were read, made to leave by a revocation or by a check of the roles: the operation goes nowhere, and its counter stays free for the replica to submit it again once it joins again. Only an append already under way still reaches the log.
    if (open.discarded || open.connections.get(replica) !== connection) return;
    session.record(operation);
    if (subPage === 'taken') return refuse(operation, 'invalid');
    let events: BlockEvent[];
    try {
      events = open.tree.apply(operation);
    } catch (err) {
      if (err instanceof PageBlockTreeError) return refuse(operation, 'invalid');
      throw err;
    }
    // Block Moved changes nothing outside the tree: a page block moves only inside its page, so its sub-page keeps its parent.
    const inserted = events.find((event) => event.type === 'BlockInserted');
    let seq: Seq;
    try {
      // The log acknowledges the operation to its author once the append commits and the sub-page of a page block exists, so whoever learns of the page block can open its sub-page.
      seq = await open.log!.append(operation, inserted && (() => createSubPage(this.#ports.pages, open.page, inserted.subPage)));
    } catch (err) {
      if (!(err instanceof SubPageTakenError)) throw err;
      await this.#replay(open);
      return refuse(operation, 'invalid');
    }
    open.unsnapshotted.push(operation);
    for (const [other, peer] of open.connections) if (other !== replica) peer.relayed(seq, operation);
    this.#deleted(
      open,
      seq,
      events.filter((event): event is BlockDeleted => event.type === 'BlockDeleted'),
    );
    if (open.unsnapshotted.length % this.#ports.snapshotEvery === 0) void this.#snapshot(open);
  }

  /**
   * Publishes each Block Deleted and deletes the sub-pages of the page blocks they list, each once,
   * since the Block Deleted of a block and those of the blocks nested in it all list a page block
   * nested in them. Nothing waits for them: the deletion of a sub-page waits for Kafka.
   */
  #deleted(open: OpenPage, seq: Seq, events: readonly BlockDeleted[]): void {
    for (const event of events) this.#ports.publisher.blockDeleted(event);
    void this.#deleteSubPages(open, seq, new Set(events.flatMap((event) => event.pageBlocks.map((pageBlock) => pageBlock.subPage))));
  }

  /**
   * Deletes sub-pages of the page outside its queue. Until they are gone no snapshot of the page
   * reaches `seq`, so a stop leaves the page behind its log and the replay at start deletes them; a
   * page whose deletions are under way stays in memory, and leaves it after them. Resolves once
   * they are done, or stopped by `close`.
   */
  #deleteSubPages(open: OpenPage, seq: Seq, subPages: Iterable<PageId>): Promise<void> {
    const deleted = [...subPages];
    if (deleted.length === 0) return Promise.resolve();
    open.deleting.push(seq);
    return Promise.all(deleted.map((subPage) => this.#deleteSubPage(subPage))).then(() => {
      // Stopped by `close`, the deletions are left to the replay at start.
      if (this.#closed) return;
      open.deleting.splice(open.deleting.indexOf(seq), 1);
      // The operations the deletions held out of the snapshot go into it now, if there are enough of them, or as the page leaves memory.
      if (open.unsnapshotted.length >= this.#ports.snapshotEvery) void this.#snapshot(open);
      void this.#left(open);
    });
  }

  /** Deletes a sub-page, trying again a second after each failure, as when the database is down for a while, until Editing stops. */
  async #deleteSubPage(subPage: PageId): Promise<void> {
    for (;;) {
      try {
        return await deleteSubPage(this.#ports.pages, this.#ports.publisher, subPage);
      } catch (err) {
        this.#ports.failed(err);
        if (err instanceof PageError) return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (this.#closed) return;
    }
  }

  /** The replica of `connection` leaves the session, if it is still on it, and the others get the presence. */
  #gone(open: OpenPage, replica: ReplicaId, connection: Connection): void {
    if (open.connections.get(replica) !== connection) return;
    const present = open.session.presence();
    open.connections.delete(replica);
    open.session.leave(replica);
    this.#present(open, present);
    void this.#left(open);
  }

  /** Ends the session for a connection at once: none of its operations still in the queue runs. */
  #end(open: OpenPage, replica: ReplicaId, connection: Connection, reason: CloseReason): void {
    const present = open.session.presence();
    open.connections.delete(replica);
    open.session.leave(replica);
    connection.close(reason);
    this.#present(open, present);
    void this.#left(open);
  }

  /**
   * A page that nobody has open any more leaves memory: once the commands queued before have run,
   * such as an append under way when the last connection closed, its snapshot takes the rest of its
   * log, beside its queue, so a join meanwhile finds the page as it is; then a command in the queue
   * takes the page out. Resolves once that command has run.
   */
  #left(open: OpenPage): Promise<void> {
    if (open.connections.size > 0 || open.discarded) return Promise.resolve();
    if (open.leaving) open.leftAgain = true;
    open.leaving ??= this.#enqueue(open, async () => {})
      .then(() => this.#snapshot(open))
      .then(() => this.#enqueue(open, () => this.#evict(open)));
    return open.leaving;
  }

  /**
   * Takes the page from memory if nobody has opened it meanwhile, no command waits behind and the
   * snapshot holds the whole log: its next join replays only what comes after the snapshot. A
   * snapshot that failed, or sub-pages still being deleted, keep the page.
   */
  async #evict(open: OpenPage): Promise<void> {
    open.leaving = undefined;
    if (open.connections.size > 0 || open.discarded) return;
    // Commands queued meanwhile go first, such as an operation whose connection closed while it waited for its role: the page leaves after them, and after the operations of a collaborator who came and went while it was leaving.
    if (open.queued > 0 || open.leftAgain) {
      open.leftAgain = false;
      void this.#left(open);
      return;
    }
    if (open.unsnapshotted.length === 0 && this.#open.get(open.session.page) === open) this.#open.delete(open.session.page);
  }

  /**
   * Extends the snapshot of the page with the operations of the log after it, compacted, beside the
   * queue of the page, so no command waits for it: the thread compacts only the operations since
   * the last snapshot, a slice of text at a time. It stops before an operation whose sub-pages are
   * still being deleted. Resolves once it is written, or has failed and left those operations to
   * the next one.
   */
  #snapshot(open: OpenPage): Promise<void> {
    const { page } = open.session;
    const written = (this.#snapshots.get(page) ?? Promise.resolve()).then(async () => {
      // The page was deleted, and its content is going or gone: a snapshot would outlive it. One already being written still can.
      if (open.session.closed) return;
      const operations = open.unsnapshotted.slice(0, Math.max(0, Math.min(...open.deleting) - 1 - open.snapshotSeq));
      if (operations.length === 0) return;
      const seq = open.snapshotSeq + operations.length;
      const compaction = new Compaction();
      let text = 0;
      for (const operation of operations) {
        compaction.add(operation);
        if (operation.type === 'insertText') text += operation.text.length;
        // The commands of the pages run between the slices.
        if (text < MAX_JOINED_TEXT) continue;
        text = 0;
        await new Promise((resolve) => setImmediate(resolve));
      }
      let reached = seq;
      if (open.session.closed) return;
      try {
        await this.#ports.snapshots.extend(page, open.snapshotSeq, seq, compaction.operations);
      } catch (err) {
        this.#ports.failed(err);
        // The write, or an earlier one that failed, may have committed with its reply lost: the session goes on from the seq the snapshot reached.
        reached = await this.#ports.snapshots.seq(page).catch(() => open.snapshotSeq);
        if (reached <= open.snapshotSeq || reached > seq) return;
      }
      open.unsnapshotted.splice(0, reached - open.snapshotSeq);
      open.snapshotSeq = reached;
    });
    this.#snapshots.set(page, written);
    void written.then(() => {
      if (this.#snapshots.get(page) === written) this.#snapshots.delete(page);
    });
    return written;
  }

  /** Sends the presence to every replica of the page when it is no longer `before`, and to `joined` whatever it is. It goes through no log: it is not content of the page. */
  #present(open: OpenPage, before: readonly UserId[], joined?: Connection): void {
    const now = open.session.presence();
    const changed = now.length !== before.length || now.some((user, i) => user !== before[i]);
    for (const connection of open.connections.values()) if (changed || connection === joined) connection.presence(now);
  }

  /** Runs `command` after the commands of the page queued before it; a failure discards the session. Resolves once it has run. */
  #enqueue(open: OpenPage, command: () => Promise<void>): Promise<void> {
    open.queued++;
    open.queue = open.queue
      .then(() => {
        open.queued--;
        return command();
      })
      .catch((err: unknown) => this.#discard(open, err));
    return open.queue;
  }

  #discard(open: OpenPage, err: unknown): void {
    this.#ports.failed(err);
    if (open.discarded) return;
    open.discarded = true;
    if (this.#open.get(open.session.page) === open) this.#open.delete(open.session.page);
    for (const connection of open.connections.values()) connection.close('unavailable');
    open.connections.clear();
  }
}
