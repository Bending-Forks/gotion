import type { Id, Operation, PageId, Seq } from '../domain/document.ts';

/**
 * The session log of the pages: for each page, the operations Editing accepted, in order,
 * each at its `seq`, from 1. It is the Event Sourcing of Editing.
 */
export interface SessionLog {
  /** The last `seq` of the log of `page`, 0 if it holds no operation. */
  lastSeq(page: PageId): Promise<Seq>;
  /**
   * Appends `operation` to the log of `page` at `seq`, and resolves only once the append is
   * committed. The append of a page block also claims its sub-page, in the same commit. Rejects
   * with {@link LogExtendedError} if the log already has `seq`, and with {@link SubPageTakenError}
   * if a page block of any page already claimed the sub-page; either way nothing is appended.
   */
  append(page: PageId, seq: Seq, operation: Operation): Promise<void>;
  /** The operations of `page` after `seq`, in the order of the log. */
  after(page: PageId, seq: Seq): Promise<LoggedOperation[]>;
  /** The operation of `page` with the id `id`, if the log has it. */
  find(page: PageId, id: Id): Promise<LoggedOperation | undefined>;
  /**
   * Delete block tree, of a deleted page: removes its log, its snapshot and the numbers of its
   * replicas, but not the claims of the sub-pages of its page blocks, so no page block takes the id
   * of a deleted sub-page again.
   */
  drop(page: PageId): Promise<void>;
}

/** An operation of the session log, at its `seq`. */
export type LoggedOperation = { readonly seq: Seq; readonly operation: Operation };

/**
 * A snapshot of a page: the operations that rebuild its Page Block Tree as the session log left it
 * at `seq`, those of the log up to there as `compact` of the Page Block Tree makes them.
 */
export type Snapshot = { readonly seq: Seq; readonly operations: readonly Operation[] };

/** The snapshots of the pages: a replay starts from the last one of its page and reads the session log after it. */
export interface SnapshotStore {
  /** The last snapshot of `page`, if it has one. */
  last(page: PageId): Promise<Snapshot | undefined>;
  /** The `seq` the last snapshot of `page` reaches, 0 when it has none, without reading its operations. */
  seq(page: PageId): Promise<Seq>;
  /**
   * Extends the snapshot of `page` from `from`, 0 when it has none, to `seq` with `operations`,
   * which rebuild those of the log after `from` up to `seq`. Rejects, writing nothing, if the
   * snapshot of the page is not at `from`.
   */
  extend(page: PageId, from: Seq, seq: Seq, operations: readonly Operation[]): Promise<void>;
  /** The pages whose session log goes past their last snapshot. */
  behind(): Promise<PageId[]>;
}

/**
 * The log of a page already has the `seq` of an append: another instance of Editing extended it,
 * so this one holds a stale page and may acknowledge nothing more of it. Its session cannot go on
 * here: the replicas join again later.
 */
export class LogExtendedError extends Error {
  constructor(page: PageId, seq: Seq) {
    super(`the session log of page ${page} already has seq ${seq}`);
    this.name = 'LogExtendedError';
  }
}

/**
 * A page block of the append holds a sub-page that a page block of a session log, of this page or
 * another, already holds: two pages, perhaps on two instances of Editing, inserted one with the
 * same sub-page at the same time. The operation is refused; the session goes on.
 */
export class SubPageTakenError extends Error {
  constructor(page: PageId, subPage: PageId) {
    super(`a page block of page ${page} holds sub-page ${subPage}, which another page block already holds`);
    this.name = 'SubPageTakenError';
  }
}

/** The replicas that have a page open. */
export interface Collaborators {
  /** Tells the replica of `id`, in the session of `page`, that its operation is in the log at `seq`. */
  ack(page: PageId, id: Id, seq: Seq): void;
}

/**
 * The session log of one page as this instance of Editing extends it: it knows the last `seq` of
 * the page, read when the page is opened and advanced by each append.
 */
export class PageLog {
  readonly page: PageId;
  readonly #log: SessionLog;
  readonly #collaborators: Collaborators;
  #seq: Seq;

  private constructor(page: PageId, seq: Seq, log: SessionLog, collaborators: Collaborators) {
    this.page = page;
    this.#seq = seq;
    this.#log = log;
    this.#collaborators = collaborators;
  }

  static async open(page: PageId, log: SessionLog, collaborators: Collaborators): Promise<PageLog> {
    return new PageLog(page, await log.lastSeq(page), log, collaborators);
  }

  /** The last `seq` of the page. */
  get seq(): Seq {
    return this.#seq;
  }

  /**
   * Appends an operation the Page Block Tree accepted at the next `seq` of the page and, once the
   * append is committed and `committed` has resolved, acknowledges it to the replica of its id.
   * Returns that `seq`. The caller appends the operations of a page one at a time.
   *
   * If another instance extended the log, it rejects with {@link LogExtendedError} and sends no
   * ack. The `seq` stays where it was, so every later append is refused the same way. A sub-page
   * already taken rejects with {@link SubPageTakenError}, with no ack either. If `committed`
   * rejects, so does the append, with no ack, but the operation stays in the log at its `seq`.
   */
  async append(operation: Operation, committed?: () => Promise<void>): Promise<Seq> {
    const seq = this.#seq + 1;
    await this.#log.append(this.page, seq, operation);
    this.#seq = seq;
    await committed?.();
    this.#collaborators.ack(this.page, operation.id, seq);
    return seq;
  }
}
