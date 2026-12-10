// Headless collaborator built on the real web client Session, adding ack/relay/catch-up/lifecycle instrumentation.
import {
  decodeServerMessage,
  idKey,
  type Id,
  type Operation,
  type Replica,
  type ReplicaId,
  type Seq,
  type ServerMessage,
} from '@gotion/crdt';
import {
  IN_FLIGHT,
  Session,
  SESSION_TIMING,
  type ClientMeasure,
  type SessionEnd,
  type SessionState,
  type SessionTiming,
} from '../../client/web/src/session.ts';

export type AckRecord = {
  readonly id: Id;
  readonly idKey: string;
  readonly seq: Seq;
  readonly operation: Operation;
  readonly sentAt: number;
  readonly ackedAt: number;
  readonly latencyMs: number;
  /** True when the operation was confirmed via its own relayed entry after a resumed rejoin. */
  readonly viaRejoin: boolean;
};

export type RelayedRecord = {
  readonly seq: Seq;
  readonly operation: Operation;
  readonly idKey: string;
  readonly appliedAt: number;
};

export type LifecycleEvent = {
  readonly at: number;
  readonly type: 'joined' | 'reconnecting' | 'ended';
  readonly resumed?: boolean;
  readonly replica?: ReplicaId;
  readonly seq?: Seq;
  readonly end?: SessionEnd;
  readonly closeCode?: number;
};

export type CollaboratorOptions = {
  readonly url: string;
  readonly connect: (url: string) => WebSocket;
  readonly timing?: SessionTiming;
  readonly inFlight?: number;
  readonly random?: () => number;
  readonly now?: () => number;
  readonly joinTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onAck?: (record: AckRecord) => void;
  readonly onRelayed?: (record: RelayedRecord) => void;
  readonly onRefused?: (ids: readonly Id[], reason: 'invalid' | 'forbidden', at: number) => void;
  readonly onWithdraw?: (operations: readonly Operation[]) => void;
  readonly onMeasure?: (measure: ClientMeasure, seconds: number) => void;
  readonly onLifecycle?: (event: LifecycleEvent) => void;
};

export interface Collaborator {
  readonly session: Session;
  readonly joinMs: number;
  readonly replica: Replica;
  readonly replicaId: ReplicaId;
  /** Operations from the initial snapshot received on the first join. */
  readonly initialSnapshot: readonly Operation[];
  /** Operations from the most recent full-snapshot join (updates on non-resumed rejoins). */
  readonly latestSnapshot: readonly Operation[];
  /** Increments each time a full-snapshot join replaces the Replica (1 on initial join, 2+ on non-resumed rejoin). */
  readonly snapshotGeneration: number;
  /** Highest sequence number whose operation has actually been applied to the local Replica. */
  readonly seq: Seq;
  /** Target sequence number advertised by the server on a resumed rejoin until missed relays catch up. */
  readonly catchUpSeq: Seq;
  /** True when the Replica has applied every operation through `catchUpSeq` with no pending remote relay. */
  readonly caughtUp: boolean;
  readonly status: SessionState['status'];
  readonly pendingCount: number;
  readonly acked: readonly AckRecord[];
  readonly refusedCount: number;
  /** Operations dropped unacknowledged when a non-resumed rejoin reset the Replica to a fresh snapshot. */
  readonly droppedCount: number;
  readonly reconnects: number;
  readonly lifecycle: readonly LifecycleEvent[];
  /** Applies `operations` locally (by default) and submits them through the Session. */
  submit(operations: readonly Operation[], options?: { readonly applyLocal?: boolean; readonly typedAt?: number }): void;
  /** Waits until all submitted operations have been acknowledged or settled. */
  drain(timeoutMs?: number, signal?: AbortSignal): Promise<void>;
  /** Waits until the session is joined and has caught up through its resumed replay target. */
  waitForJoined(timeoutMs?: number, signal?: AbortSignal): Promise<void>;
  /** Waits until the session is joined, caught up, and has applied at least `targetSeq`. */
  waitForSeq(targetSeq: Seq, timeoutMs?: number, signal?: AbortSignal): Promise<void>;
  /** Leaves the session gracefully, flushing pending operations, and waits for the underlying WebSocket to close. */
  leave(timeoutMs?: number): Promise<void>;
  /** Aborts the session immediately without sending any remaining queued operations. */
  abort(timeoutMs?: number): Promise<void>;
}

type PendingOp = {
  readonly operation: Operation;
  readonly sentAt: number;
};

type Waiter = {
  readonly check: () => boolean;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
  readonly cleanup: () => void;
  readonly rejectOnEnd: boolean;
};

/** Opens a real `Session` on `options.url`, attaches a Replica-backed View, and resolves once initially joined. */
export async function openCollaborator(options: CollaboratorOptions): Promise<Collaborator> {
  const now = options.now ?? (() => performance.now());
  const joinTimeoutMs = options.joinTimeoutMs ?? 30_000;
  const startedAt = now();

  const pendingByKey = new Map<string, PendingOp>();
  const acked: AckRecord[] = [];
  const lifecycle: LifecycleEvent[] = [];
  const waiters = new Set<Waiter>();
  // Coordinates `view.receive` (Replica apply) and the passive `relayed` listener regardless of delivery order.
  const appliedRemoteAt = new Map<string, number>();
  const pendingRelayed = new Map<string, { readonly seq: Seq; readonly operation: Operation }>();

  let currentPage: SessionState['page'] = null;
  let handle: ReturnType<Session['attach']> | null = null;
  let initialSnapshot: Operation[] = [];
  let latestSnapshot: Operation[] = [];
  let snapshotGeneration = 0;
  let appliedSeq: Seq = 0;
  let catchUpSeq: Seq = 0;
  let joinFramePending = true;
  let joinMs = 0;
  let initialJoined = false;
  let refusedCount = 0;
  let droppedCount = 0;
  let reconnects = 0;
  let lastCloseCode: number | undefined;
  let activeSocket: WebSocket | null = null;
  let activeSocketClosed: Promise<void> = Promise.resolve();
  let aborted = false;

  const isCaughtUp = (): boolean => !joinFramePending && appliedSeq >= catchUpSeq && pendingRelayed.size === 0;

  const emitLifecycle = (event: LifecycleEvent) => {
    lifecycle.push(event);
    options.onLifecycle?.(event);
  };

  const failWaiters = (reason: Error) => {
    for (const waiter of [...waiters]) {
      if (!waiter.rejectOnEnd) {
        continue;
      }
      waiter.cleanup();
      waiters.delete(waiter);
      waiter.reject(reason);
    }
  };

  const wakeWaiters = () => {
    for (const waiter of [...waiters]) {
      if (waiter.check()) {
        waiter.cleanup();
        waiters.delete(waiter);
        waiter.resolve();
      }
    }
  };

  const waitUntil = (what: string, check: () => boolean, timeoutMs: number, rejectOnEnd: boolean, signal?: AbortSignal): Promise<void> => {
    if (check()) {
      return Promise.resolve();
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error(`aborted while waiting for ${what}`));
    }
    if (rejectOnEnd && session.state.status === 'ended') {
      return Promise.reject(new Error(`session ended (${session.state.end ?? 'unknown'}) while waiting for ${what}`));
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        waiter.cleanup();
        waiters.delete(waiter);
        reject(signal!.reason instanceof Error ? signal!.reason : new Error(`aborted while waiting for ${what}`));
      };
      const timer = setTimeout(() => {
        waiter.cleanup();
        waiters.delete(waiter);
        reject(
          new Error(
            `timed out waiting for ${what} after ${timeoutMs} ms (status=${session.state.status}, pending=${pendingByKey.size}, appliedSeq=${appliedSeq}, catchUpSeq=${catchUpSeq})`,
          ),
        );
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const waiter: Waiter = { check, resolve, reject, cleanup, rejectOnEnd };
      signal?.addEventListener('abort', onAbort, { once: true });
      waiters.add(waiter);
    });
  };

  const settleAck = (id: Id, seq: Seq, viaRejoin: boolean, at: number) => {
    const key = idKey(id);
    const pending = pendingByKey.get(key);
    if (pending === undefined) {
      return;
    }
    pendingByKey.delete(key);
    const record: AckRecord = {
      id,
      idKey: key,
      seq,
      operation: pending.operation,
      sentAt: pending.sentAt,
      ackedAt: at,
      latencyMs: Math.max(0, at - pending.sentAt),
      viaRejoin,
    };
    acked.push(record);
    options.onAck?.(record);
  };

  const handleServerMessage = (message: ServerMessage, at: number) => {
    switch (message.type) {
      case 'sessionJoined': {
        if (message.snapshot !== undefined) {
          // Full snapshot: Session has already applied all snapshot operations up to `message.seq`.
          latestSnapshot = [...message.snapshot.operations];
          snapshotGeneration++;
          if (!initialJoined) {
            initialSnapshot = [...latestSnapshot];
            joinMs = Math.max(0, at - startedAt);
            initialJoined = true;
          }
          appliedSeq = message.seq;
          catchUpSeq = 0;
          appliedRemoteAt.clear();
          pendingRelayed.clear();
        } else {
          // Resumed rejoin: missed operations follow as `relayed` messages; keep `appliedSeq` at what Replica holds.
          catchUpSeq = message.seq;
        }
        joinFramePending = false;
        emitLifecycle({
          at,
          type: 'joined',
          resumed: message.snapshot === undefined,
          replica: message.replica,
          seq: message.seq,
        });
        wakeWaiters();
        return;
      }
      case 'ack': {
        appliedSeq = Math.max(appliedSeq, message.seq);
        settleAck(message.id, message.seq, false, at);
        wakeWaiters();
        return;
      }
      case 'relayed': {
        const key = idKey(message.operation.id);
        if (currentPage !== null && message.operation.id.replica === currentPage.number) {
          // Own operation replayed on a resumed rejoin: already present in the local Replica.
          appliedSeq = Math.max(appliedSeq, message.seq);
          settleAck(message.operation.id, message.seq, true, at);
        } else {
          const appliedAt = appliedRemoteAt.get(key);
          if (appliedAt !== undefined) {
            appliedRemoteAt.delete(key);
            appliedSeq = Math.max(appliedSeq, message.seq);
            options.onRelayed?.({ seq: message.seq, operation: message.operation, idKey: key, appliedAt });
          } else {
            pendingRelayed.set(key, { seq: message.seq, operation: message.operation });
          }
        }
        wakeWaiters();
        return;
      }
      case 'refused': {
        refusedCount += message.ids.length;
        for (const id of message.ids) {
          pendingByKey.delete(idKey(id));
        }
        options.onRefused?.(message.ids, message.reason, at);
        wakeWaiters();
        return;
      }
      default:
        return;
    }
  };

  const wrappedConnect = (url: string): WebSocket => {
    const socket = options.connect(url);
    activeSocket = socket;
    const rawSend = socket.send.bind(socket);
    // Once aborted, drop any further outgoing frames so Session.leave() cannot flush queued edits.
    socket.send = ((data: Parameters<WebSocket['send']>[0]) => {
      if (aborted) {
        return;
      }
      rawSend(data);
    }) as WebSocket['send'];
    const closed = Promise.withResolvers<void>();
    activeSocketClosed = closed.promise;
    const onMessage = (event: MessageEvent) => {
      const at = now();
      let message: ServerMessage;
      try {
        message = decodeServerMessage(String(event.data));
      } catch {
        return;
      }
      handleServerMessage(message, at);
    };
    // Registering the message listener on `open` ensures Session's `onmessage` (assigned synchronously
    // right after `connect` returns) runs first and updates Replica/state before our observer runs.
    socket.addEventListener('open', () => {
      socket.addEventListener('message', onMessage);
    });
    socket.addEventListener('close', (event) => {
      lastCloseCode = event.code;
      socket.removeEventListener('message', onMessage);
      closed.resolve();
    });
    return socket;
  };

  const session = new Session(options.url, {
    timing: options.timing ?? SESSION_TIMING,
    inFlight: options.inFlight ?? IN_FLIGHT,
    random: options.random,
    now,
    measure: options.onMeasure,
    rendered: (then) => then(),
    connect: wrappedConnect,
  });

  const attachCurrentPage = (page: NonNullable<SessionState['page']>) => {
    if (currentPage !== null && currentPage !== page) {
      // Non-resumed rejoin: Session dropped unacknowledged ops and reset the Replica to the snapshot.
      droppedCount += pendingByKey.size;
      pendingByKey.clear();
      appliedRemoteAt.clear();
      pendingRelayed.clear();
    }
    currentPage = page;
    handle = session.attach({
      receive: (operations, done) => {
        try {
          for (const operation of operations) {
            page.replica.apply(operation);
          }
          done();
          const appliedAt = now();
          for (const operation of operations) {
            const key = idKey(operation.id);
            const queued = pendingRelayed.get(key);
            if (queued !== undefined) {
              pendingRelayed.delete(key);
              appliedSeq = Math.max(appliedSeq, queued.seq);
              options.onRelayed?.({ seq: queued.seq, operation: queued.operation, idKey: key, appliedAt });
            } else {
              appliedRemoteAt.set(key, appliedAt);
            }
          }
          wakeWaiters();
        } catch (err) {
          done(err);
        }
      },
      withdraw: (operations) => {
        page.replica.withdraw(operations);
        for (const operation of operations) {
          pendingByKey.delete(idKey(operation.id));
        }
        options.onWithdraw?.(operations);
        wakeWaiters();
      },
    });
  };

  let lastStatus: SessionState['status'] = session.state.status;
  session.subscribe(() => {
    const state = session.state;
    if (state.page !== null && state.page !== currentPage) {
      attachCurrentPage(state.page);
    }
    if (state.status !== lastStatus) {
      lastStatus = state.status;
      if (state.status === 'reconnecting') {
        joinFramePending = true;
        reconnects++;
        emitLifecycle({ at: now(), type: 'reconnecting', closeCode: lastCloseCode });
      } else if (state.status === 'ended') {
        emitLifecycle({ at: now(), type: 'ended', end: state.end, closeCode: lastCloseCode });
        failWaiters(new Error(`session ended (${state.end ?? 'unknown'}, close=${lastCloseCode ?? 'none'})`));
      }
    }
    wakeWaiters();
  });

  try {
    await waitUntil('initial session join', () => initialJoined && session.state.page !== null && handle !== null, joinTimeoutMs, true, options.signal);
  } catch (err) {
    session.leave();
    throw err;
  }

  return {
    session,
    get joinMs() {
      return joinMs;
    },
    get replica() {
      if (session.state.page === null) {
        throw new Error('collaborator has no joined page replica');
      }
      return session.state.page.replica;
    },
    get replicaId() {
      if (session.state.page === null) {
        throw new Error('collaborator has no joined replica id');
      }
      return session.state.page.number;
    },
    get initialSnapshot() {
      return initialSnapshot;
    },
    get latestSnapshot() {
      return latestSnapshot;
    },
    get snapshotGeneration() {
      return snapshotGeneration;
    },
    get seq() {
      return appliedSeq;
    },
    get catchUpSeq() {
      return catchUpSeq;
    },
    get caughtUp() {
      return isCaughtUp();
    },
    get status() {
      return session.state.status;
    },
    get pendingCount() {
      return pendingByKey.size;
    },
    acked,
    get refusedCount() {
      return refusedCount;
    },
    get droppedCount() {
      return droppedCount;
    },
    get reconnects() {
      return reconnects;
    },
    lifecycle,

    submit(operations, submitOptions = {}) {
      if (handle === null || session.state.page === null) {
        throw new Error(`cannot submit while session status is ${session.state.status}`);
      }
      const applyLocal = submitOptions.applyLocal ?? true;
      const sentAt = now();
      for (const operation of operations) {
        if (applyLocal) {
          session.state.page.replica.apply(operation);
        }
        pendingByKey.set(idKey(operation.id), { operation, sentAt });
      }
      handle.submit(operations, submitOptions.typedAt);
    },

    drain(timeoutMs = 30_000, signal) {
      return waitUntil('pending operations to drain', () => pendingByKey.size === 0, timeoutMs, true, signal);
    },

    waitForJoined(timeoutMs = 30_000, signal) {
      return waitUntil('session to be joined and caught up', () => session.state.status === 'joined' && isCaughtUp(), timeoutMs, true, signal);
    },

    waitForSeq(targetSeq, timeoutMs = 30_000, signal) {
      return waitUntil(
        `applied seq >= ${targetSeq}`,
        () => session.state.status === 'joined' && isCaughtUp() && appliedSeq >= targetSeq,
        timeoutMs,
        true,
        signal,
      );
    },

    async leave(timeoutMs = 10_000) {
      const socket = activeSocket;
      const closed = activeSocketClosed;
      session.leave();
      if (socket !== null && socket.readyState !== WebSocket.CLOSED) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          closed,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
          }),
        ]).finally(() => clearTimeout(timer));
      }
    },

    async abort(timeoutMs = 5_000) {
      aborted = true;
      const socket = activeSocket;
      const closed = activeSocketClosed;
      session.leave();
      if (socket !== null && socket.readyState !== WebSocket.CLOSED) {
        socket.close();
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          closed,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
          }),
        ]).finally(() => clearTimeout(timer));
      }
    },
  };
}
