// The session of a page with Editing over its WebSocket: it joins, submits the operations of the user, applies those of the
// others, takes back the refused ones, and joins again when the connection drops. It imports nothing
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

/**
 * How many operations of the user wait for their ack at once, at most: the others go as the acks come. Editing closes with
 * 4503 the connection of an operation that finds 1 000 others waiting in the queue of its page, and would close it again
 * at each rejoin if the client sent a longer backlog all at once.
 */
export const IN_FLIGHT = 100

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
  /** Whether Editing answered a ping on this connection, so it reads every message of the client. */
  readonly understood: boolean
}

/**
 * What shows the page, the adapter of the editor: it applies to the replica, then shows, the operations of the others,
 * calling `done` once it shows them, which may be later, as after the composition of an input method, or with the
 * error the replica threw applying them; and takes back those of the user Editing refused.
 */
export type View = {
  receive(operations: readonly Operation[], done: (error?: unknown) => void): void
  withdraw(operations: readonly Operation[]): void
}

/** The times the client measures and sends to Editing, as `sendMeasures` of its OpenAPI specification names them. */
export type ClientMeasure = 'render' | 'ack' | 'remoteRender' | 'interactive'

export type SessionOptions = {
  timing?: SessionTiming
  connect?: (url: string) => WebSocket
  random?: () => number
  inFlight?: number
  /** Takes each time the session measures, in seconds. */
  measure?: (measure: ClientMeasure, seconds: number) => void
  /** The clock of the measures, in milliseconds: `performance.now`, the one the editor stamps a keystroke with. */
  now?: () => number
  /** When the user opened the page, on that clock, which `interactive` is timed from: by default, when the session starts. */
  openedAt?: number
  /** Calls `then` once what the view shows now is on the screen: after the next paint of the browser. */
  rendered?: (then: () => void) => void
  /** When the tab was last in the background, on the clock of the measures, `Infinity` while it is: a time that overlaps it is not measured. */
  hiddenAt?: () => number
  /** Called when the page tree of the workspace changed, and at each join, since a change may have come while the session was not joined. */
  treeChanged?: () => void
}

// The session also runs on Node.js, in a test of Editing, with neither
const browser = globalThis as {
  document?: { hidden: boolean; addEventListener(type: 'visibilitychange', listener: () => void): void }
  requestAnimationFrame?: (callback: () => void) => number
}

// A tab in the background draws nothing and throttles its timers, so a time that overlaps it would time how long it stayed there
let hiddenAt = browser.document?.hidden ? Infinity : -Infinity
browser.document?.addEventListener('visibilitychange', () => {
  hiddenAt = browser.document!.hidden ? Infinity : performance.now()
})

// A frame runs before the browser paints it: the task after it comes once the change is on the screen
const nextFrame = (then: () => void) => {
  if (browser.requestAnimationFrame) {
    browser.requestAnimationFrame(() => setTimeout(then, 0))
  } else {
    setTimeout(then, 0)
  }
}

/** A change the user typed: when, and its last operation, whose ack times it; withdrawn when Editing refused it. */
type Typed = { readonly at: number; readonly last: string; withdrawn: boolean }

const same = (a: Id, b: Id) => a.replica === b.replica && a.counter === b.counter

export class Session {
  readonly #url: string
  readonly #timing: SessionTiming
  readonly #connect: (url: string) => WebSocket
  readonly #random: () => number
  readonly #inFlight: number
  readonly #measure: (measure: ClientMeasure, seconds: number) => void
  readonly #now: () => number
  readonly #rendered: (then: () => void) => void
  readonly #hiddenAt: () => number
  readonly #treeChanged: () => void
  /** When the user opened the page, which the first attached view times as the page accepting input. */
  readonly #openedAt: number
  #interactive = false
  /** The typed change of each operation without an ack, and when the operation went on this connection, by `idKey`. */
  readonly #typed = new Map<string, Typed>()
  readonly #sentAt = new Map<string, number>()
  /** When Join session went on this connection. */
  #joinSentAt = 0
  /** The last round trip timed, from Submit edit to its ack or from Join session to Session Joined, in milliseconds; none until one is. */
  #roundTrip: number | undefined
  /** When the message the session is reading arrived, before it was decoded. */
  #arrivedAt = 0
  #state: SessionState = { status: 'connecting', page: null, collaborators: [], understood: false }
  readonly #listeners = new Set<() => void>()
  #socket: WebSocket | null = null
  /** Whether the socket got Session Joined, so it takes the operations. */
  #joined = false
  /** The timers of the connection, and the one before joining again. */
  readonly #timers = new Set<ReturnType<typeof setTimeout>>()
  /** The messages the connection received, so a ping tells whether one came after it, whatever the clock does. */
  #received = 0
  #attempt = 0
  /** The last seq the replica holds, or will once the view takes what waits for it. */
  #seq: Seq = 0
  /** The operations of the user without an ack, in the order they were made, all applied to the replica. */
  #pending: Operation[] = []
  /** How many of the first pending operations went on this connection. */
  #sent = 0
  /** The seq of a resumed rejoin, which the relays reach before the operations without an ack go again. */
  #catchUp = 0
  /** Whether the user left, and the session only sends what still waits before Leave session. */
  #leaving = false
  /** While leaving, the timer that gives the connection up when no ack comes. */
  #stall: ReturnType<typeof setTimeout> | undefined
  #view: View | null = null
  /** The operations of the user too long to send, and those that build on them, until they are taken back. */
  #unsent: Operation[] = []
  /** The operations of the others that came while no view was attached. */
  #waiting: Operation[] = []
  /** How many deliveries of remote operations the view has not finished applying yet, as while an input method composes. */
  #held = 0

  constructor(url: string, options: SessionOptions = {}) {
    this.#url = url
    this.#timing = options.timing ?? SESSION_TIMING
    this.#connect = options.connect ?? ((url) => new WebSocket(url))
    this.#random = options.random ?? Math.random
    this.#inFlight = options.inFlight ?? IN_FLIGHT
    this.#measure = options.measure ?? (() => {})
    this.#now = options.now ?? (() => performance.now())
    this.#rendered = options.rendered ?? nextFrame
    this.#hiddenAt = options.hiddenAt ?? (() => hiddenAt)
    this.#treeChanged = options.treeChanged ?? (() => {})
    this.#openedAt = options.openedAt ?? this.#now()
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
   * the operations the user made, already applied to the replica and shown, with the time of the keystroke that made
   * them, if any, on the clock of the session; once the page starts again, or `detach` is called, the view gets nothing
   * more and what it submits is dropped.
   */
  readonly attach = (view: View): { submit(operations: readonly Operation[], typedAt?: number): void; detach(): void } => {
    this.#view = view
    if (this.#waiting.length > 0) {
      this.#deliver(this.#waiting.splice(0), view)
    }
    // Once the view is still there at the frame
    this.#rendered(() => {
      if (!this.#interactive && this.#view === view && this.#state.status === 'joined') {
        this.#interactive = true
        this.#measured('interactive', this.#openedAt)
      }
    })
    return {
      submit: (operations, typedAt) => {
        if (this.#view === view) {
          if (typedAt !== undefined && operations.length > 0) {
            const typed: Typed = { at: typedAt, last: idKey(operations.at(-1)!.id), withdrawn: false }
            for (const operation of operations) {
              this.#typed.set(idKey(operation.id), typed)
            }
            this.#rendered(() => typed.withdrawn || this.#view !== view || this.#measured('render', typedAt))
          }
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

  /**
   * Whether the sub-page `subPage` can be opened from its page block: only while the replica, with every operation it
   * missed or received applied, shows the page block, and once Editing acknowledged a page block of the user, since
   * Editing creates the sub-page before the ack. Opened earlier, Join session may not find it, and closes with 4403.
   */
  readonly opens = (subPage: string): boolean => {
    const replica = this.#state.page?.replica
    if (this.#state.status !== 'joined' || replica === undefined || this.#seq < this.#catchUp || this.#waiting.length > 0 || this.#held > 0) {
      return false
    }
    const holds = (operation: Operation) => operation.type === 'insertBlock' && operation.content.type === 'pageBlock' && operation.content.subPage === subPage
    if (this.#pending.some(holds)) {
      return false
    }
    return replica.present().some((block) => {
      const { content } = replica.block(block)
      return content.type === 'pageBlock' && content.subPage === subPage
    })
  }

  /**
   * Leaves the session: the operations still waiting for their turn go as the acks come, then Leave session, and Editing
   * closes the connection once they all have their ack. The session ends at once; if the connection fails meanwhile, it
   * is not joined again, and what has no ack is lost.
   */
  leave(): void {
    if (this.#state.status === 'ended') {
      return
    }
    if (!this.#joined) {
      return this.#end('left')
    }
    this.#leaving = true
    this.#view = null
    this.#set({ status: 'ended', end: 'left' })
    this.#stalled()
    this.#pump()
  }

  /** Gives the connection up `deadline` after the last ack, so a leave never waits for ever on an Editing that answers the pings and takes no operation. */
  #stalled(): void {
    if (this.#stall !== undefined) {
      clearTimeout(this.#stall)
      this.#timers.delete(this.#stall)
    }
    this.#stall = this.#after(this.#timing.deadline, () => this.#disconnect(true))
  }

  #open(): void {
    const socket = this.#connect(this.#url)
    this.#socket = socket
    let opened = false
    socket.onopen = () => {
      opened = true
      this.#joinSentAt = this.#now()
      this.#send({ type: 'joinSession', version: PROTOCOL_VERSION, ...(this.#state.page !== null && { rejoin: { replica: this.#state.page.number, seq: this.#seq } }) })
      this.#ping()
    }
    socket.onmessage = (event) => {
      this.#arrivedAt = this.#now()
      this.#received++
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
      const received = this.#received
      this.#send({ type: 'ping' })
      this.#after(this.#timing.deadline, () => {
        if (this.#received === received) {
          this.#retry()
        }
      })
      this.#ping()
    })
  }

  #receive(message: ServerMessage): void {
    switch (message.type) {
      case 'sessionJoined': {
        this.#timed(this.#joinSentAt)
        this.#attempt = 0
        this.#joined = true
        this.#treeChanged()
        if (message.snapshot === undefined) {
          // Resumed: what came after the seq of the rejoin follows as relays, which acknowledge the operations of the replica
          // they hold; the others go again after them, and Editing acknowledges again what it already holds
          this.#catchUp = message.seq
          this.#set({ status: 'joined' })
          this.#pump()
          return
        }
        // A first join, or a rejoin Editing did not resume: the page starts again from the snapshot, and the operations without an ack are lost
        const replica = new Replica()
        for (const operation of message.snapshot.operations) {
          replica.apply(operation)
        }
        this.#seq = message.seq
        this.#catchUp = 0
        this.#pending = []
        this.#typed.clear()
        this.#unsent = []
        this.#waiting = []
        this.#held = 0
        this.#view = null
        this.#set({ status: 'joined', page: { replica, number: message.replica } })
        return
      }
      case 'ack': {
        this.#seq = Math.max(this.#seq, message.seq)
        const key = idKey(message.id)
        const sentAt = this.#sentAt.get(key)
        if (sentAt !== undefined) {
          this.#timed(sentAt)
        }
        const typed = this.#typed.get(key)
        if (typed?.last === key) {
          this.#measured('ack', typed.at)
        }
        this.#settle([message.id])
        return
      }
      case 'relayed': {
        this.#seq = Math.max(this.#seq, message.seq)
        const { operation } = message
        if (operation.id.replica === this.#state.page?.number) {
          // Its own, relayed after a rejoin: the replica holds it, and Editing has it in the log
          this.#settle([operation.id])
        } else if (this.#view === null) {
          this.#waiting.push(operation)
        } else {
          // On one clock: from its arrival to its render, once the view shows it, plus the last round trip, which covers
          // the way from Editing; the relays a resumed rejoin catches up on are old
          const measure = message.seq > this.#catchUp && this.#roundTrip !== undefined ? { arrivedAt: this.#arrivedAt, roundTrip: this.#roundTrip } : undefined
          this.#deliver([operation], this.#view, measure)
        }
        this.#pump()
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
      case 'pageTreeChanged':
        this.#treeChanged()
        return
      case 'pong':
        if (!this.#state.understood) {
          this.#set({ understood: true })
        }
        return
    }
  }

  /**
   * Hands `operations` to `view`, counting the delivery until the view finishes applying them, and times its remote
   * render when `measure` is given. A callback from an older view, after another attached or the page started again,
   * is ignored.
   */
  #deliver(operations: readonly Operation[], view: View, measure?: { readonly arrivedAt: number; readonly roundTrip: number }): void {
    let settled = false
    this.#held++
    view.receive(operations, (error) => {
      if (settled || this.#view !== view) {
        return
      }
      settled = true
      this.#held--
      if (error !== undefined) {
        // Applied later, out of the handler of the message
        this.#end('malformed')
      } else if (measure !== undefined) {
        this.#rendered(() => this.#view === view && this.#measured('remoteRender', measure.arrivedAt, measure.roundTrip))
      }
    })
  }

  /** Takes the operations of one change of the editor. */
  #submit(operations: readonly Operation[]): void {
    this.#pending.push(...operations)
    // Editing would close the connection on a message longer than it reads, and again on each rejoin: the change with such
    // an operation is taken back whole, with what builds on it, as if Editing had refused it, so a paste over a selection
    // does not delete the selection alone
    const tooLong = (operation: Operation) => new TextEncoder().encode(encodeClientMessage({ type: 'submitEdit', operation })).length > MAX_MESSAGE_BYTES
    if (operations.some((operation) => buildsOn(operation, this.#unsent) || tooLong(operation))) {
      if (this.#unsent.length === 0) {
        // Once the change of the editor is over
        queueMicrotask(() => this.#refuse(this.#unsent.splice(0).map((unsent) => unsent.id)))
      }
      this.#unsent.push(...operations)
    }
    this.#pump()
  }

  /** Sends the pending operations whose turn came, up to the operations in flight, stopping at one too long to send. */
  #pump(): void {
    if (!this.#joined || this.#seq < this.#catchUp) {
      return
    }
    while (this.#sent < Math.min(this.#inFlight, this.#pending.length)) {
      const operation = this.#pending[this.#sent]!
      if (this.#unsent.includes(operation)) {
        return
      }
      this.#send({ type: 'submitEdit', operation })
      this.#sentAt.set(idKey(operation.id), this.#now())
      this.#sent++
    }
    if (this.#leaving && this.#sent === this.#pending.length) {
      this.#send({ type: 'leaveSession' })
      this.#leaving = false
    }
  }

  /** Drops from the pending operations those with `ids`, acknowledged or taken back, and sends those whose turn came. */
  #settle(ids: readonly Id[]): void {
    if (this.#state.status === 'ended') {
      this.#stalled()
    }
    const done = (operation: Operation) => ids.some((id) => same(id, operation.id))
    for (const id of ids) {
      this.#typed.delete(idKey(id))
      this.#sentAt.delete(idKey(id))
    }
    this.#sent -= this.#pending.slice(0, this.#sent).filter(done).length
    this.#pending = this.#pending.filter((operation) => !done(operation))
    this.#pump()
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
    for (const operation of taken) {
      const typed = this.#typed.get(idKey(operation.id))
      if (typed !== undefined) {
        typed.withdrawn = true
      }
    }
    this.#settle(taken.map((operation) => operation.id))
    if (this.#view === null) {
      this.#state.page?.replica.withdraw(taken)
    } else {
      this.#view.withdraw(taken)
    }
  }

  #closed(code: number): void {
    if (this.#state.status === 'ended') {
      // The user left, and Editing closed after Leave session or the connection failed meanwhile
      return this.#disconnect(false)
    }
    switch (code) {
      case CLOSE_CODES.unavailable:
        return this.#retry()
      case CLOSE_CODES.forbidden:
        return this.#end('forbidden')
      case CLOSE_CODES.replaced:
        return this.#end('replaced')
      case CLOSE_CODES.unsupportedVersion:
        return this.#end('unsupportedVersion')
    }
    // Any other code of Gotion, known or not, as malformed; a close without one, such as Editing stopping or the network,
    // as unavailable, 1000 included, since Editing sends it only after Leave session, or after Session Closed, which ends the session first
    if (code >= 4000 && code <= 4999) {
      return this.#end('malformed')
    }
    this.#retry()
  }

  /** Gives the connection up, and joins again after the backoff: the page is read-only meanwhile. */
  #retry(): void {
    if (this.#state.status === 'ended') {
      return this.#disconnect(true)
    }
    this.#disconnect(true)
    this.#set({ status: 'reconnecting', understood: false })
    this.#after(backoff(this.#attempt++, this.#timing, this.#random), () => this.#open())
  }

  #end(end: SessionEnd, close = true): void {
    this.#disconnect(close)
    if (this.#state.status !== 'ended') {
      this.#set({ status: 'ended', end })
    }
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
    this.#sent = 0
    this.#sentAt.clear()
    if (socket !== null) {
      socket.onopen = socket.onmessage = socket.onclose = null
      if (close) {
        socket.close()
      }
    }
  }

  /** Gives the measure the time from `since` to now plus `more`, in seconds, unless the tab was in the background meanwhile. */
  #measured(measure: ClientMeasure, since: number, more = 0): void {
    if (this.#hiddenAt() < since) {
      this.#measure(measure, (Math.max(0, this.#now() - since) + more) / 1000)
    }
  }

  /** Takes the round trip from `since` to now as the last one, unless the tab was in the background meanwhile. */
  #timed(since: number): void {
    if (this.#hiddenAt() < since) {
      this.#roundTrip = this.#now() - since
    }
  }

  #send(message: ClientMessage): void {
    this.#socket?.send(encodeClientMessage(message))
  }

  #after(wait: number, then: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.#timers.delete(timer)
      then()
    }, wait)
    this.#timers.add(timer)
    return timer
  }

  #set(change: Partial<SessionState>): void {
    this.#state = { ...this.#state, ...change }
    for (const listener of this.#listeners) {
      listener()
    }
  }
}
