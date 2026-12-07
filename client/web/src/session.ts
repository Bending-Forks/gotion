// The session of a page with Editing over its WebSocket: it joins, submits the operations of the user, applies those of the
// others, takes back the refused ones, and joins again when the connection drops (ADR-01, ADR-02). It imports nothing
// but the CRDT, and no editor: a view, the adapter of the editor, shows what the session gives it.
import {
  buildsOn,
  CLOSE_CODES,
  decodeServerMessage,
  encodeClientMessage,
  idKey,
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  Replica,
  UnsupportedVersionError,
  type ClientMessage,
  type Id,
  type Operation,
  type ReplicaId,
  type Seq,
  type ServerMessage,
  type UserId,
} from '@gotion/crdt'

/**
 * How the session tells a dead connection and comes back, in milliseconds: a ping every `ping`, and a connection with no
 * message from Editing within `deadline` of a ping, or not open within `deadline`, is dead; before attempt n of joining
 * again, from 0, it waits a random time up to `retry` × 2ⁿ, at most `maxRetry`. The tests give shorter ones.
 */
export const SESSION_TIMING = { ping: 5_000, deadline: 10_000, retry: 500, maxRetry: 10_000 }

export type SessionTiming = typeof SESSION_TIMING

/** The wait before attempt `attempt` of joining again, from 0: full jitter over an exponential backoff, so the clients of an instance that restarts do not all come back at once. */
export function backoff(attempt: number, timing: SessionTiming = SESSION_TIMING, random: () => number = Math.random): number {
  return random() * Math.min(timing.maxRetry, timing.retry * 2 ** attempt)
}

/** The URL of the WebSocket of the session of `pageId`, on the gateway at `origin`, the origin of the client. */
export function sessionUrl(pageId: string, origin: { protocol: string; host: string }): string {
  return `${origin.protocol === 'https:' ? 'wss:' : 'ws:'}//${origin.host}/v1/pages/${pageId}/session`
}

/**
 * Why a session ended for good: the user left (`left`), may not read the page (`forbidden`), another connection took the
 * replica over (`replaced`), Editing and the client do not understand each other (`malformed`, `unsupportedVersion`: the
 * client reloads), or the page was deleted (`closed`).
 */
export type SessionEnd = 'left' | 'forbidden' | 'replaced' | 'malformed' | 'unsupportedVersion' | 'closed'

export type SessionState = {
  /** Before the first join, joined, waiting to join again (the page is then read-only, as there is no offline editing), or over for good. */
  readonly status: 'connecting' | 'joined' | 'reconnecting' | 'ended'
  readonly end?: SessionEnd
  /** The page the replica holds since the last join that brought a snapshot, with the number Editing gave the replica; a new object each time it starts again. */
  readonly page: { readonly replica: Replica; readonly number: ReplicaId } | null
  /** The users who have the page open, from the last Presence. */
  readonly collaborators: readonly UserId[]
}

/** What shows the page, the adapter of the editor: it applies to the replica, then shows, the operations of the others, and takes back those of the user Editing refused. */
export type View = {
  receive(operations: readonly Operation[]): void
  withdraw(operations: readonly Operation[]): void
}

export type SessionOptions = {
  timing?: SessionTiming
  connect?: (url: string) => WebSocket
  random?: () => number
}

const same = (a: Id, b: Id) => a.replica === b.replica && a.counter === b.counter

export class Session {
  readonly #url: string
  readonly #timing: SessionTiming
  readonly #connect: (url: string) => WebSocket
  readonly #random: () => number
  #state: SessionState = { status: 'connecting', page: null, collaborators: [] }
  readonly #listeners = new Set<() => void>()
  #socket: WebSocket | null = null
  /** Whether the socket got Session Joined, so it takes the operations. */
  #joined = false
  /** The timers of the connection, and the one before joining again. */
  readonly #timers = new Set<ReturnType<typeof setTimeout>>()
  #lastMessage = 0
  #attempt = 0
  /** The last seq the replica holds, or will once the view takes what waits for it. */
  #seq: Seq = 0
  /** The operations of the user without an ack, in the order they were made, all applied to the replica. */
  #pending: Operation[] = []
  #view: View | null = null
  /** The operations of the user too long to send, and those that build on them, until they are taken back. */
  #unsent: Operation[] = []
  /** The operations of the others that came while no view was attached. */
  #waiting: Operation[] = []

  constructor(url: string, options: SessionOptions = {}) {
    this.#url = url
    this.#timing = options.timing ?? SESSION_TIMING
    this.#connect = options.connect ?? ((url) => new WebSocket(url))
    this.#random = options.random ?? Math.random
    this.#open()
  }

  get state(): SessionState {
    return this.#state
  }

  /** Calls `listener` whenever the state changes; returns the function that stops it. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * Shows the page of the current state in `view`, which first gets the operations that came before it. `submit` takes
   * the operations the user made, already applied to the replica; once the page starts again, or `detach` is called,
   * the view gets nothing more and what it submits is dropped.
   */
  readonly attach = (view: View): { submit(operations: readonly Operation[]): void; detach(): void } => {
    this.#view = view
    if (this.#waiting.length > 0) {
      view.receive(this.#waiting.splice(0))
    }
    return {
      submit: (operations) => {
        if (this.#view === view) {
          this.#submit(operations)
        }
      },
      detach: () => {
        if (this.#view === view) {
          this.#view = null
        }
      },
    }
  }

  /** Leaves the session: Editing closes the connection once the operations submitted before have their ack. */
  leave(): void {
    if (this.#state.status === 'ended') {
      return
    }
    const socket = this.#socket
    const joined = this.#joined
    this.#end('left', !joined)
    if (socket !== null && joined) {
      socket.send(encodeClientMessage({ type: 'leaveSession' }))
      // In case Editing never answers, as when the connection went silent
      setTimeout(() => socket.close(), this.#timing.deadline)
    }
  }

  #open(): void {
    const socket = this.#connect(this.#url)
    this.#socket = socket
    let opened = false
    socket.onopen = () => {
      opened = true
      this.#send({ type: 'joinSession', version: PROTOCOL_VERSION, ...(this.#state.page !== null && { rejoin: { replica: this.#state.page.number, seq: this.#seq } }) })
      this.#ping()
    }
    socket.onmessage = (event) => {
      this.#lastMessage = Date.now()
      let message: ServerMessage
      try {
        message = decodeServerMessage(String(event.data))
      } catch (err) {
        this.#end(err instanceof UnsupportedVersionError ? 'unsupportedVersion' : 'malformed')
        return
      }
      try {
        this.#receive(message)
      } catch {
        // An operation the replica cannot apply or take back: it may have diverged, so the client reloads
        this.#end('malformed')
      }
    }
    socket.onclose = (event) => this.#closed(event.code)
    this.#after(this.#timing.deadline, () => {
      if (!opened) {
        this.#retry()
      }
    })
  }

  // Each ping has its own deadline, measured from when it went: a timer that fires late, as in a tab in the
  // background, then finds the answer that came meanwhile.
  #ping(): void {
    this.#after(this.#timing.ping, () => {
      const sent = Date.now()
      this.#send({ type: 'ping' })
      this.#after(this.#timing.deadline, () => {
        if (this.#lastMessage < sent) {
          this.#retry()
        }
      })
      this.#ping()
    })
  }

  #receive(message: ServerMessage): void {
    switch (message.type) {
      case 'sessionJoined': {
        this.#attempt = 0
        this.#joined = true
        if (message.snapshot === undefined) {
          // Resumed: what came after the seq of the rejoin follows as relays, and Editing acknowledges again what it already holds
          for (const operation of this.#pending) {
            this.#send({ type: 'submitEdit', operation })
          }
          this.#set({ status: 'joined' })
          return
        }
        // A first join, or a rejoin Editing did not resume: the page starts again from the snapshot, and the operations without an ack are lost
        const replica = new Replica()
        for (const operation of message.snapshot.operations) {
          replica.apply(operation)
        }
        this.#seq = message.seq
        this.#pending = []
        this.#unsent = []
        this.#waiting = []
        this.#view = null
        this.#set({ status: 'joined', page: { replica, number: message.replica } })
        return
      }
      case 'ack':
        this.#seq = Math.max(this.#seq, message.seq)
        this.#pending = this.#pending.filter((operation) => !same(operation.id, message.id))
        return
      case 'relayed': {
        this.#seq = Math.max(this.#seq, message.seq)
        const { operation } = message
        if (operation.id.replica === this.#state.page?.number) {
          // Its own, relayed after a rejoin: the replica holds it, and Editing has it in the log
          this.#pending = this.#pending.filter((own) => !same(own.id, operation.id))
        } else if (this.#view === null) {
          this.#waiting.push(operation)
        } else {
          this.#view.receive([operation])
        }
        return
      }
      case 'refused':
        this.#refuse(message.ids)
        return
      case 'presence':
        this.#set({ collaborators: message.collaborators })
        return
      case 'sessionClosed':
        this.#end('closed')
        return
      case 'pong':
        return
    }
  }

  #submit(operations: readonly Operation[]): void {
    // Editing would close the connection on a message longer than it reads, and again on each rejoin: such an operation is
    // taken back, with those that build on it, as if Editing had refused it
    for (const operation of operations) {
      this.#pending.push(operation)
      const message: ClientMessage = { type: 'submitEdit', operation }
      if (buildsOn(operation, this.#unsent) || new TextEncoder().encode(encodeClientMessage(message)).length > MAX_MESSAGE_BYTES) {
        if (this.#unsent.length === 0) {
          // Once the change of the editor that made it is over
          queueMicrotask(() => this.#refuse(this.#unsent.splice(0).map((unsent) => unsent.id)))
        }
        this.#unsent.push(operation)
      } else if (this.#joined) {
        this.#send(message)
      }
    }
  }

  /** Takes back the operations of the user with `ids`, and those without an ack that build on them, directly or through others. */
  #refuse(ids: readonly Id[]): void {
    const refused = new Set(ids.map(idKey))
    const taken: Operation[] = []
    for (const operation of this.#pending) {
      if (refused.has(idKey(operation.id)) || buildsOn(operation, taken)) {
        taken.push(operation)
      }
    }
    // Those Editing refuses later on their own, as they build on one it refused, are no longer there
    if (taken.length === 0) {
      return
    }
    this.#pending = this.#pending.filter((operation) => !taken.includes(operation))
    if (this.#view === null) {
      this.#state.page?.replica.withdraw(taken)
    } else {
      this.#view.withdraw(taken)
    }
  }

  #closed(code: number): void {
    switch (code) {
      case CLOSE_CODES.unavailable:
        return this.#retry()
      case CLOSE_CODES.forbidden:
        return this.#end('forbidden')
      case CLOSE_CODES.replaced:
        return this.#end('replaced')
      case CLOSE_CODES.unsupportedVersion:
        return this.#end('unsupportedVersion')
      case 1000:
        return this.#end('left')
    }
    // Any other code of Gotion, known or not, as malformed; a close without one, such as Editing stopping or the network, as unavailable
    if (code >= 4000 && code <= 4999) {
      return this.#end('malformed')
    }
    this.#retry()
  }

  /** Gives the connection up, and joins again after the backoff: the page is read-only meanwhile. */
  #retry(): void {
    this.#disconnect(true)
    this.#set({ status: 'reconnecting' })
    this.#after(backoff(this.#attempt++, this.#timing, this.#random), () => this.#open())
  }

  #end(end: SessionEnd, close = true): void {
    this.#disconnect(close)
    this.#set({ status: 'ended', end })
  }

  /** Stops the timers and stops listening to the socket, which is closed if `close`. */
  #disconnect(close: boolean): void {
    for (const timer of this.#timers) {
      clearTimeout(timer)
    }
    this.#timers.clear()
    const socket = this.#socket
    this.#socket = null
    this.#joined = false
    if (socket !== null) {
      socket.onopen = socket.onmessage = socket.onclose = null
      if (close) {
        socket.close()
      }
    }
  }

  #send(message: ClientMessage): void {
    this.#socket?.send(encodeClientMessage(message))
  }

  #after(wait: number, then: () => void): void {
    const timer = setTimeout(() => {
      this.#timers.delete(timer)
      then()
    }, wait)
    this.#timers.add(timer)
  }

  #set(change: Partial<SessionState>): void {
    this.#state = { ...this.#state, ...change }
    for (const listener of this.#listeners) {
      listener()
    }
  }
}
