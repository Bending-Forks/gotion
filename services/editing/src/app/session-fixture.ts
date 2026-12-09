// For the tests of the session: its ports in memory, and the operations a client makes.
import type { Id, Operation, PageId, Seq } from '../domain/document.ts';
import { RootPage, SubPage, type PageDeleted } from '../domain/page.ts';
import type { BlockDeleted } from '../domain/page-block-tree.ts';
import { RolesUnavailableError, type Access, type AccessLookupService, type UserId } from './access.ts';
import { cascadeDeletion } from './page-deleted.ts';
import { PageExistsError, ParentDeletedError, type PageRepository } from './page-repository.ts';
import { LogExtendedError, SubPageTakenError, type LoggedOperation, type SessionLog, type Snapshot, type SnapshotStore } from './session-log.ts';
import { EditingSessions, type ReplicaRegistry, type SessionPorts } from './session.ts';

export const WORKSPACE = '6f1c2b7e-0d4a-4c8e-9b3f-2a5d7e9c1b40';
export const PAGE = '1e7a3c5b-9d2f-4a6e-8c1b-3f5d7a9e2c41';
export const ALICE = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
export const BOB = '1b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e';
export const VIEWER = '2c3d4e5f-6a7b-4c8d-ae9f-1a2b3c4d5e6f';
export const STRANGER = '3d4e5f6a-7b8c-4d9e-bf0a-2b3c4d5e6f7a';

/** A block of text at the top of the page, inserted by `replica` with `counter`. */
export const block = (replica: number, counter: number): Operation & { type: 'insertBlock' } => ({
  type: 'insertBlock',
  version: 2,
  id: { replica, counter },
  at: { parent: null, side: 'right' },
  place: { parent: null, key: 'a0' },
  content: { type: 'text' },
});

/** A page block at the top of the page, holding `subPage`. */
export const pageBlock = (replica: number, counter: number, subPage: PageId): Operation => ({
  type: 'insertBlock',
  version: 2,
  id: { replica, counter },
  at: { parent: null, side: 'right' },
  place: { parent: null, key: 'a0' },
  content: { type: 'pageBlock', subPage },
});

/** Text typed right after the element `after`, by `replica` from `counter`. */
export const text = (replica: number, counter: number, after: Id, typed: string): Operation => ({
  type: 'insertText',
  version: 2,
  id: { replica, counter },
  at: { parent: after, side: 'right' },
  text: typed,
});

/**
 * The ports of the session in memory: one root page, with the pages the policies create, which can
 * hold back or fail their creation and refuse a sub-page whose parent is gone, the accesses of Alice and Bob (change) and of the Viewer
 * (read), a session log that can hold its appends back or refuse them, the snapshots, whose writing
 * it can hold back or whose reply it can lose, the numbers of the replicas, and the events published and failures the session
 * reported. `cascade` runs the policy on Page Deleted on the events published so far, as the consumer of the topic of
 * Editing does, with the sessions of the deleted pages closed on `sessions`.
 */
export function memoryPorts() {
  const page = new RootPage(PAGE, WORKSPACE);
  const pageList = [page];
  const accesses = new Map<UserId, Access | 'unavailable'>([
    [ALICE, 'change'],
    [BOB, 'change'],
    [VIEWER, 'read'],
  ]);
  const role = async (user: UserId, workspace: string) => {
    const access = workspace === WORKSPACE ? accesses.get(user) : undefined;
    if (access === 'unavailable') throw new RolesUnavailableError(user, workspace);
    return access;
  };
  const access: AccessLookupService = { access: role };
  const held: (() => void)[] = [];
  const control = {
    /** Holds every append back until `release`. */
    hold: false,
    /** Makes the next append fail as if another instance had extended the log. */
    extended: false,
    /** Makes an append commit and then fail, as when the connection drops before the reply. */
    lostReply: false,
    /** Holds the creation of every page back until `release`. */
    holdPages: false,
    /** Makes the creation and the removal of a page fail, as if the database were down. */
    pagesDown: false,
    /** Holds the writing of every snapshot back until `release`. */
    holdSnapshots: false,
    /** Makes the writing of a snapshot commit and then fail, as when the connection drops before the reply. */
    lostSnapshotReply: false,
    release() {
      for (const commit of held.splice(0)) commit();
    },
  };
  const pages: PageRepository = {
    get: async (id) => pageList.find((stored) => stored.id === id),
    getRoot: async (workspace) => pageList.find((stored): stored is RootPage => stored instanceof RootPage && stored.workspace === workspace),
    async add(added) {
      if (control.holdPages) await new Promise<void>((resolve) => held.push(resolve));
      if (control.pagesDown) throw new Error('the database is down');
      if (pageList.some((stored) => stored.id === added.id)) throw new PageExistsError(added);
      if (added instanceof SubPage && !pageList.some((stored) => stored.id === added.parent)) throw new ParentDeletedError(added);
      pageList.push(added);
    },
    subPagesOf: async (id) => pageList.filter((stored) => stored instanceof SubPage && stored.parent === id).map((stored) => stored.id),
    inWorkspace: async (workspace) => pageList.filter((stored) => stored.workspace === workspace),
    save: async () => true,
    async remove(id) {
      if (control.pagesDown) throw new Error('the database is down');
      const at = pageList.findIndex((stored) => stored.id === id);
      if (at >= 0) pageList.splice(at, 1);
    },
  };

  const entries: LoggedOperation[] = [];
  // The `seq` after which each read of a log started.
  const reads: Seq[] = [];
  const claimed = new Set<PageId>();
  // The log of each page; `entries` is that of the root page.
  const logs = new Map<PageId, LoggedOperation[]>([[PAGE, entries]]);
  const logOf = (page: PageId) => logs.get(page) ?? logs.set(page, []).get(page)!;
  const log: SessionLog = {
    lastSeq: async (page) => logOf(page).length,
    async append(page, seq, operation) {
      if (control.hold) await new Promise<void>((resolve) => held.push(resolve));
      if (control.extended || seq !== logOf(page).length + 1) throw new LogExtendedError(page, seq);
      if (operation.type === 'insertBlock' && operation.content.type === 'pageBlock') {
        if (claimed.has(operation.content.subPage)) throw new SubPageTakenError(page, operation.content.subPage);
        claimed.add(operation.content.subPage);
      }
      logOf(page).push({ seq, operation });
      if (control.lostReply) throw new Error('the connection dropped before the reply');
    },
    after: async (page, seq: Seq) => {
      reads.push(seq);
      return logOf(page).filter((entry) => entry.seq > seq);
    },
    find: async (page, id) => logOf(page).find((entry) => entry.operation.id.replica === id.replica && entry.operation.id.counter === id.counter),
    async drop(page) {
      logs.delete(page);
      stored.delete(page);
    },
  };

  const stored = new Map<PageId, Snapshot>();
  const snapshots: SnapshotStore = {
    last: async (page) => stored.get(page),
    seq: async (page) => stored.get(page)?.seq ?? 0,
    async extend(page, from, seq, operations) {
      if (control.holdSnapshots) await new Promise<void>((resolve) => held.push(resolve));
      const at = stored.get(page);
      if ((at?.seq ?? 0) !== from) throw new Error(`the snapshot of page ${page} is not at seq ${from}`);
      stored.set(page, { seq, operations: [...(at?.operations ?? []), ...operations] });
      if (control.lostSnapshotReply) throw new Error('the connection dropped before the reply');
    },
    behind: async () => [...logs].filter(([page, logged]) => logged.length > (stored.get(page)?.seq ?? 0)).map(([page]) => page),
  };

  const numbers: UserId[] = [];
  const replicas: ReplicaRegistry = {
    add: async (_page, user) => numbers.push(user),
    userOf: async (_page, replica) => numbers[replica - 1],
  };

  const events: BlockDeleted[] = [];
  const deletedPages: PageDeleted[] = [];
  const failures: unknown[] = [];
  const replays: number[] = [];
  const publisher = { pageDeleted: async (event: PageDeleted) => void deletedPages.push(event), blockDeleted: (event: BlockDeleted) => void events.push(event) };
  const ports: SessionPorts = {
    pages,
    access,
    log,
    replicas,
    publisher,
    failed: (err) => void failures.push(err),
    replayed: (seconds) => void replays.push(seconds),
    maxWaiting: 1000,
    snapshots,
    snapshotEvery: 1000,
    instances: 1,
    ordinal: 0,
  };
  let cascaded = 0;
  const cascade = async (sessions: EditingSessions) => {
    for (; cascaded < deletedPages.length; cascaded++) await cascadeDeletion({ pages, publisher, sessions: { close: async (page) => sessions.pageDeleted(page) }, log }, deletedPages[cascaded]!.pageId);
  };
  return { ports, sessions: () => new EditingSessions(ports), cascade, accesses, pageList, entries, reads, claimed, control, stored, events, deletedPages, failures, replays };
}
