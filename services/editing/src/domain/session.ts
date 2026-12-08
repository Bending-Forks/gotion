import { encodeOperation, lastCounter, type Operation, type PageId, type ReplicaId, type UserId } from '@gotion/crdt';
import type { WorkspaceId } from './page.ts';

export { buildsOn } from '@gotion/crdt';

/**
 * Whether two operations are the same, by their canonical JSON: the one of the session log, which
 * the store gives back decoded, against the one a replica submitted again.
 */
export function sameOperation(a: Operation, b: Operation): boolean {
  return encodeOperation(a) === encodeOperation(b);
}

/** Join session on a session that is closed: its page was deleted. */
export class SessionClosedError extends Error {
  constructor(page: PageId) {
    super(`the session of page ${page} is closed: the page was deleted`);
    this.name = 'SessionClosedError';
  }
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
  /** How many replicas each user has in the session, in the order the users came. */
  readonly #present = new Map<UserId, number>();
  /** The greatest counter each replica of the page used, also after it left. */
  readonly #counters = new Map<ReplicaId, number>();
  #closed = false;

  constructor(page: PageId, workspace: WorkspaceId) {
    this.page = page;
    this.workspace = workspace;
  }

  /**
   * Join session: the replica `replica`, given to `user`, takes part in the session.
   *
   * @throws {SessionClosedError} once the session is closed.
   */
  join(replica: ReplicaId, user: UserId): void {
    if (this.#closed) throw new SessionClosedError(this.page);
    if (this.#collaborators.get(replica) === user) return;
    this.leave(replica);
    this.#collaborators.set(replica, user);
    this.#present.set(user, (this.#present.get(user) ?? 0) + 1);
  }

  /** Leave session: the replica no longer takes part in the session. */
  leave(replica: ReplicaId): void {
    const user = this.#collaborators.get(replica);
    if (user === undefined) return;
    this.#collaborators.delete(replica);
    const left = this.#present.get(user)! - 1;
    if (left === 0) this.#present.delete(user);
    else this.#present.set(user, left);
  }

  /**
   * Close session, when its page is deleted: every replica leaves, and the session takes no join any
   * more, so no edit either, since only a replica in the session submits one.
   */
  close(): void {
    this.#closed = true;
    this.#collaborators.clear();
    this.#present.clear();
  }

  /** Whether the session is closed. */
  get closed(): boolean {
    return this.#closed;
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
   * The presence: the users who have the page open, each once however many replicas they have in the
   * session, in the order they came. A user keeps their place while one of their replicas stays, so
   * the order changes only when a user comes or goes.
   */
  presence(): UserId[] {
    return [...this.#present.keys()];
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
