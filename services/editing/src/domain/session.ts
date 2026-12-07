import { characterCount, encodeOperation, type Id, type IdRange, type Operation, type PageId, type ReplicaId, type UserId } from '@gotion/crdt';
import type { WorkspaceId } from './page.ts';

/** The last counter an operation takes: an insertion of text takes one per character. */
function lastCounter(operation: Operation): number {
  return operation.id.counter + (operation.type === 'insertText' ? characterCount(operation.text) - 1 : 0);
}

/** The ids an operation refers to, as ranges of the counters of one replica. */
function references(operation: Operation): IdRange[] {
  const one = (id: Id | null | undefined): IdRange[] => (id ? [{ replica: id.replica, counter: id.counter, length: 1 }] : []);
  switch (operation.type) {
    case 'insertBlock':
      return [...one(operation.at.parent), ...one(operation.place.parent)];
    case 'updateBlock':
    case 'deleteBlock':
      return one(operation.block);
    case 'moveBlock':
      return [...one(operation.block), ...one(operation.place.parent)];
    case 'joinBlock':
      return [...one(operation.block), ...one(operation.at.parent)];
    case 'insertText':
      return one(operation.at.parent);
    case 'deleteText':
      return [...operation.ranges];
    case 'setMark':
      return [...one(operation.start.element), ...one(operation.end?.element)];
  }
}

/**
 * Whether `operation` builds on one of `refused`: it refers to the id of one of them, or to an id
 * one of them inserted, such as a character of its text. Its author made it on a replica that held
 * them, so it is refused with them.
 */
export function buildsOn(operation: Operation, refused: readonly Operation[]): boolean {
  return references(operation).some((range) =>
    refused.some((other) => other.id.replica === range.replica && other.id.counter < range.counter + range.length && range.counter <= lastCounter(other)),
  );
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
  /** How many replicas each user has in the session, in the order the users came. */
  readonly #present = new Map<UserId, number>();
  /** The greatest counter each replica of the page used, also after it left. */
  readonly #counters = new Map<ReplicaId, number>();

  constructor(page: PageId, workspace: WorkspaceId) {
    this.page = page;
    this.workspace = workspace;
  }

  /** Join session: the replica `replica`, given to `user`, takes part in the session. */
  join(replica: ReplicaId, user: UserId): void {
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
