import { characterCount, encodeOperation, type Operation, type PageId, type ReplicaId, type UserId } from '@gotion/crdt';
import type { WorkspaceId } from './page.ts';

/** The last counter an operation takes: an insertion of text takes one per character. */
function lastCounter(operation: Operation): number {
  return operation.id.counter + (operation.type === 'insertText' ? characterCount(operation.text) - 1 : 0);
}

/**
 * Whether two operations are the same, by their canonical JSON: the one of the session log, which
 * the store gives back decoded, against the one a replica submitted again.
 */
export function sameOperation(a: Operation, b: Operation): boolean {
  return encodeOperation(a) === encodeOperation(b);
}

/**
 * The root of the Real-time Editing Session aggregate: the shared editing of one page, which
 * `Page.openSession` opens. It knows the replicas that joined it, each with the user it was given
 * to, and the last counter each replica of the page used, so that it can tell the next operation of
 * a replica from one submitted again.
 */
export class RealTimeEditingSession {
  readonly page: PageId;
  /** The workspace of the page, which never changes, for the checks of the roles. */
  readonly workspace: WorkspaceId;
  readonly #collaborators = new Map<ReplicaId, UserId>();
  /** The greatest counter each replica of the page used, also after it left. */
  readonly #counters = new Map<ReplicaId, number>();

  constructor(page: PageId, workspace: WorkspaceId) {
    this.page = page;
    this.workspace = workspace;
  }

  /** Join session: the replica `replica`, given to `user`, takes part in the session. */
  join(replica: ReplicaId, user: UserId): void {
    this.#collaborators.set(replica, user);
  }

  /** Leave session: the replica no longer takes part in the session. */
  leave(replica: ReplicaId): void {
    this.#collaborators.delete(replica);
  }

  /** The user of a replica that takes part in the session, if it does. */
  collaborator(replica: ReplicaId): UserId | undefined {
    return this.#collaborators.get(replica);
  }

  /** The replicas that take part in the session. */
  replicas(): ReplicaId[] {
    return [...this.#collaborators.keys()];
  }

  /**
   * Whether `operation`, submitted by `replica`, is its next one: it carries the number of the
   * replica and a counter greater than every counter the replica used before. Any other operation
   * is one already in the session log, submitted again after a reconnect, or else is refused.
   */
  follows(replica: ReplicaId, operation: Operation): boolean {
    return operation.id.replica === replica && operation.id.counter > (this.#counters.get(replica) ?? 0);
  }

  /** Records the counters `operation` used, as its replica submitted it or as the session log holds it. */
  record(operation: Operation): void {
    const { replica } = operation.id;
    this.#counters.set(replica, Math.max(this.#counters.get(replica) ?? 0, lastCounter(operation)));
  }
}
