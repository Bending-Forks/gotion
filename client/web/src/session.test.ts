import {
  CLOSE_CODES,
  decodeClientMessage,
  encodeServerMessage,
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION as version,
  type ClientMessage,
  type DeleteText,
  type Id,
  type InsertBlock,
  type InsertText,
  type Operation,
  type ServerMessage,
} from '@gotion/crdt'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { backoff, Session, SESSION_TIMING, type View } from './session'

/** A WebSocket the test drives: it opens, delivers messages and closes when told, and records what the session sends. */
class FakeSocket {
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  readonly sent: ClientMessage[] = []
  closed = false
  readonly url: string

  constructor(url: string) {
    this.url = url
  }

  send(data: string) {
    this.sent.push(decodeClientMessage(data))
  }

  close() {
    this.closed = true
  }

  open() {
    this.onopen?.()
  }

  receive(message: ServerMessage) {
    this.onmessage?.({ data: encodeServerMessage(message) })
  }

  drop(code = 1006) {
    this.onclose?.({ code })
  }

  /** What the session sent, pings left out. */
  messages() {
    return this.sent.filter((message) => message.type !== 'ping')
  }
}

let sockets: FakeSocket[]
let random: number

beforeEach(() => {
  vi.useFakeTimers()
  sockets = []
  random = 1
})
afterEach(() => vi.useRealTimers())

const URL = 'ws://gotion.test/v1/pages/p/session'

function start(treeChanged?: () => void) {
  return new Session(URL, {
    treeChanged,
    connect: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket as unknown as WebSocket
    },
    random: () => random,
  })
}

const last = () => sockets.at(-1)!

/** A view that applies what it is given to the replica of the session, as the adapter does, and records it. */
function view(session: Session) {
  const replica = session.state.page!.replica
  const received: Operation[] = []
  const withdrawn: Operation[][] = []
  const shown: View = {
    receive: (operations, show) => {
      operations.forEach((operation) => replica.apply(operation))
      received.push(...operations)
      show()
    },
    withdraw: (operations) => {
      replica.withdraw(operations)
      withdrawn.push([...operations])
    },
  }
  const handle = session.attach(shown)
  /** Makes an operation on the replica, as the adapter does, and submits it. */
  const make = <T extends Operation>(build: (id: Id) => T): T => {
    const operation = build({ replica: session.state.page!.number, counter: replica.counter + 1 })
    replica.apply(operation)
    handle.submit([operation])
    return operation
  }
  /** Makes several operations in one change of the editor, and submits them together, as the adapter does. */
  const change = (...builds: ((id: Id) => Operation)[]): Operation[] => {
    const operations = builds.map((build) => {
      const operation = build({ replica: session.state.page!.number, counter: replica.counter + 1 })
      replica.apply(operation)
      return operation
    })
    handle.submit(operations)
    return operations
  }
  return {
    replica,
    received,
    withdrawn,
    handle,
    change,
    block: () => make((id): InsertBlock => ({ type: 'insertBlock', version, id, at: replica.positionAfter(null), place: { parent: null, key: 'a0' }, content: { type: 'text' } })),
    type: (after: Id, text: string) => make((id): InsertText => ({ type: 'insertText', version, id, at: replica.positionAfter(after), text })),
  }
}

/** An operation of replica 9, another collaborator. */
const theirs = (counter: number): InsertBlock => ({
  type: 'insertBlock',
  version,
  id: { replica: 9, counter },
  at: { parent: null, side: 'right' },
  place: { parent: null, key: 'a0' },
  content: { type: 'text' },
})

/** A session joined as replica 2 of a page that holds `snapshot`. */
function joined(snapshot: Operation[] = []) {
  const session = start()
  last().open()
  last().receive({ type: 'sessionJoined', replica: 2, seq: snapshot.length, snapshot: { operations: snapshot } })
  return session
}

test('the wait before each attempt is random, between 0 and a bound that doubles from 0.5 s up to 10 s', () => {
  expect([0, 1, 2, 3, 4, 5, 6, 50].map((attempt) => backoff(attempt, SESSION_TIMING, () => 1))).toEqual([500, 1000, 2000, 4000, 8000, 10_000, 10_000, 10_000])
  expect(backoff(3, SESSION_TIMING, () => 0)).toBe(0)
  expect(backoff(3, SESSION_TIMING, () => 0.25)).toBe(1000)
})

test('the session joins the page on its WebSocket, and its replica starts from the snapshot', () => {
  const session = start()
  expect(last().url).toBe(URL)
  expect(session.state.status).toBe('connecting')
  last().open()
  expect(last().messages()).toEqual([{ type: 'joinSession', version }])

  last().receive({ type: 'sessionJoined', replica: 2, seq: 1, snapshot: { operations: [theirs(1)] } })

  expect(session.state).toMatchObject({ status: 'joined', page: { number: 2 } })
  expect(session.state.page!.replica.present()).toEqual([{ replica: 9, counter: 1 }])
})

test('the operations of the user go to Editing, and those of the others to the view, also those that came before it was attached', () => {
  const session = joined()
  last().receive({ type: 'relayed', seq: 1, operation: theirs(1) })
  const v = view(session)
  expect(v.received).toEqual([theirs(1)])

  const mine = v.block()
  last().receive({ type: 'relayed', seq: 2, operation: theirs(3) })

  expect(last().messages().slice(1)).toEqual([{ type: 'submitEdit', operation: mine }])
  expect(v.received).toEqual([theirs(1), theirs(3)])
})

test('the users of the last Presence are the collaborators', () => {
  const session = joined()
  last().receive({ type: 'presence', collaborators: ['alice', 'bob'] })
  expect(session.state.collaborators).toEqual(['alice', 'bob'])
})

test('the page tree is read again at each join, since a change may have come while the session was not joined, and at each Page Tree Changed', () => {
  const treeChanged = vi.fn()
  start(treeChanged)
  last().open()
  expect(treeChanged).not.toHaveBeenCalled()
  last().receive({ type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  expect(treeChanged).toHaveBeenCalledTimes(1)

  last().receive({ type: 'pageTreeChanged' })
  expect(treeChanged).toHaveBeenCalledTimes(2)

  last().drop()
  vi.advanceTimersByTime(500)
  last().open()
  last().receive({ type: 'sessionJoined', replica: 2, seq: 0 })
  expect(treeChanged).toHaveBeenCalledTimes(3)
})

test('a refusal takes back the refused operation and the operations of the user without an ack that build on it, also through others', () => {
  const session = joined()
  const v = view(session)
  const kept = v.block()
  const refused = v.block()
  const word = v.type(refused.id, 'ab')
  const more = v.type({ replica: 2, counter: word.id.counter + 1 }, 'c')
  last().receive({ type: 'ack', id: kept.id, seq: 1 })

  last().receive({ type: 'refused', ids: [refused.id], reason: 'invalid' })
  // Editing refuses on its own the operations that build on a refused one; the replica no longer holds them.
  last().receive({ type: 'refused', ids: [word.id], reason: 'invalid' })

  expect(v.withdrawn).toEqual([[refused, word, more]])
  expect(v.replica.present()).toEqual([kept.id])
})

test('an operation longer than Editing reads is taken back as refused, with those that build on it, and never sent', async () => {
  const session = joined()
  const v = view(session)
  const block = v.block()
  // Four bytes each in UTF-8, so the operation holds fewer characters than its bytes
  const long = v.type(block.id, '😀'.repeat(MAX_MESSAGE_BYTES / 4))
  const after = v.type({ replica: 2, counter: long.id.counter + MAX_MESSAGE_BYTES / 4 - 1 }, 'b')
  const other = v.block()

  await Promise.resolve()
  expect(v.withdrawn).toEqual([[long, after]])
  expect(last().messages().slice(1)).toEqual([
    { type: 'submitEdit', operation: block },
    { type: 'submitEdit', operation: other },
  ])
})

test('a change of the editor with an operation longer than Editing reads is taken back whole, with the deletion that came with it, and none of it is sent', async () => {
  const session = joined()
  const v = view(session)
  const block = v.block()
  const word = v.type(block.id, 'ab')
  // Pasting over the selected "ab": one change deletes it and inserts what was pasted
  const pasted = v.change(
    (id): DeleteText => ({ type: 'deleteText', version, id, ranges: [{ replica: 2, counter: word.id.counter, length: 2 }] }),
    (id): InsertText => ({ type: 'insertText', version, id, at: v.replica.positionAfter(block.id), text: '😀'.repeat(MAX_MESSAGE_BYTES / 4) }),
  )

  await Promise.resolve()
  expect(last().messages().slice(1)).toEqual([
    { type: 'submitEdit', operation: block },
    { type: 'submitEdit', operation: word },
  ])
  expect(v.withdrawn).toEqual([pasted])
  expect(v.replica.blocks().map((shown) => shown.text.map((span) => span.text).join(''))).toEqual(['ab'])
})

test('at most 100 operations of the user wait for their ack at once: the others go as acks and refusals come, also after a rejoin', () => {
  // Each deletes its own character of a text of another collaborator, so none builds on another
  const session = joined([theirs(1), { type: 'insertText', version, id: { replica: 9, counter: 2 }, at: { parent: { replica: 9, counter: 1 }, side: 'right' }, text: 'x'.repeat(150) }])
  const v = view(session)
  const made = Array.from({ length: 150 }, (_, at) => v.change((id): DeleteText => ({ type: 'deleteText', version, id, ranges: [{ replica: 9, counter: 2 + at, length: 1 }] }))[0]!)
  const submitted = () => last().messages().flatMap((message) => (message.type === 'submitEdit' ? [message.operation] : []))
  expect(submitted()).toEqual(made.slice(0, 100))

  made.slice(0, 10).forEach((operation, at) => last().receive({ type: 'ack', id: operation.id, seq: at + 1 }))
  expect(submitted()).toEqual(made.slice(0, 110))

  last().drop()
  vi.advanceTimersByTime(500)
  last().open()
  last().receive({ type: 'sessionJoined', replica: 2, seq: 10 })
  expect(submitted()).toEqual(made.slice(10, 110))
  last().receive({ type: 'refused', ids: [made[10]!.id], reason: 'invalid' })
  last().receive({ type: 'relayed', seq: 11, operation: made[11]! })
  expect(submitted()).toEqual(made.slice(10, 112))
})

test('leaving sends what still waits for its turn as the acks come, and only then Leave session', () => {
  const session = joined()
  const v = view(session)
  const made = Array.from({ length: 101 }, () => v.block())
  expect(last().messages()).toHaveLength(101)
  session.leave()
  expect(session.state).toMatchObject({ status: 'ended', end: 'left' })
  expect(last().messages()).toHaveLength(101)

  last().receive({ type: 'ack', id: made[0]!.id, seq: 1 })
  expect(last().messages().slice(-2)).toEqual([{ type: 'submitEdit', operation: made[100] }, { type: 'leaveSession' }])
  // A connection that drops meanwhile is not joined again
  last().drop()
  vi.advanceTimersByTime(60_000)
  expect(sockets).toHaveLength(1)
})

test('a connection that drops is joined again after the backoff with the number and the last seq, and the operations without an ack are submitted again', () => {
  const session = joined([theirs(1)])
  const v = view(session)
  const acked = v.block()
  const unacked = v.block()
  last().receive({ type: 'ack', id: acked.id, seq: 2 })
  last().receive({ type: 'relayed', seq: 3, operation: theirs(5) })

  last().drop()
  expect(session.state.status).toBe('reconnecting')
  expect(sockets).toHaveLength(1)
  vi.advanceTimersByTime(500)
  expect(sockets).toHaveLength(2)
  last().open()
  expect(last().messages()).toEqual([{ type: 'joinSession', version, rejoin: { replica: 2, seq: 3 } }])

  last().receive({ type: 'sessionJoined', replica: 2, seq: 3 })
  expect(session.state.status).toBe('joined')
  expect(last().messages().slice(1)).toEqual([{ type: 'submitEdit', operation: unacked }])

  // Its own operation relayed after the rejoin is its ack: it goes to no view, and is not submitted again after the next rejoin
  last().receive({ type: 'relayed', seq: 4, operation: unacked })
  last().drop(CLOSE_CODES.unavailable)
  vi.advanceTimersByTime(500)
  last().open()
  last().receive({ type: 'sessionJoined', replica: 2, seq: 4 })
  expect(last().messages()).toEqual([{ type: 'joinSession', version, rejoin: { replica: 2, seq: 4 } }])
  expect(v.received).toEqual([theirs(5)])
})

test('a leave whose acks stop coming closes the connection 10 s after the last one, even while Editing answers the pings', () => {
  const session = joined()
  const v = view(session)
  const socket = last()
  const made = Array.from({ length: 101 }, () => v.block())
  let answered = 0
  const wait = (ms: number) => {
    for (let waited = 0; waited < ms; waited += 100) {
      vi.advanceTimersByTime(100)
      const pings = socket.sent.filter((message) => message.type === 'ping').length
      for (; answered < pings; answered++) socket.receive({ type: 'pong' })
    }
  }
  session.leave()
  wait(5000)
  socket.receive({ type: 'ack', id: made[0]!.id, seq: 1 })
  wait(5000)
  socket.receive({ type: 'ack', id: made[1]!.id, seq: 2 })
  wait(9900)
  expect(socket.closed).toBe(false)
  wait(100)
  expect(socket.closed).toBe(true)
  expect(sockets).toHaveLength(1)
})

test('a leave that gets no ack at all closes the connection 10 s after it, even while Editing answers the pings', () => {
  const session = joined()
  const v = view(session)
  const socket = last()
  Array.from({ length: 101 }, () => v.block())
  let answered = 0
  session.leave()
  for (let waited = 0; waited < 10_000; waited += 100) {
    expect(socket.closed).toBe(false)
    vi.advanceTimersByTime(100)
    const pings = socket.sent.filter((message) => message.type === 'ping').length
    for (; answered < pings; answered++) socket.receive({ type: 'pong' })
  }
  expect(socket.closed).toBe(true)
  expect(socket.messages().at(-1)).toMatchObject({ type: 'submitEdit' })
})

test('a resumed rejoin submits again only once the relays up to the seq of Session Joined came, and not what they acknowledge', () => {
  const session = joined()
  const v = view(session)
  const first = v.block()
  const second = v.block()
  last().drop()
  vi.advanceTimersByTime(500)
  last().open()

  last().receive({ type: 'sessionJoined', replica: 2, seq: 2 })
  last().receive({ type: 'relayed', seq: 1, operation: first })
  expect(last().messages()).toEqual([{ type: 'joinSession', version, rejoin: { replica: 2, seq: 0 } }])
  last().receive({ type: 'relayed', seq: 2, operation: theirs(1) })

  expect(last().messages().slice(1)).toEqual([{ type: 'submitEdit', operation: second }])
  expect(v.received).toEqual([theirs(1)])
})

test('the backoff grows with each failed attempt, and starts again from the first after a join', () => {
  joined()
  const waits: number[] = []
  const wait = () => {
    const before = sockets.length
    let waited = 0
    while (sockets.length === before) {
      vi.advanceTimersByTime(100)
      waited += 100
    }
    waits.push(waited)
  }
  for (let attempt = 0; attempt < 7; attempt++) {
    last().drop()
    wait()
  }
  last().open()
  last().receive({ type: 'sessionJoined', replica: 2, seq: 0 })
  last().drop()
  wait()

  expect(waits).toEqual([500, 1000, 2000, 4000, 8000, 10_000, 10_000, 500])
})

test('an editor waiting to join again shows nothing new, and a rejoin Editing does not resume starts a new page from the snapshot', () => {
  const session = joined()
  const v = view(session)
  v.block()
  const first = session.state.page
  last().drop()
  vi.advanceTimersByTime(500)
  last().open()

  last().receive({ type: 'sessionJoined', replica: 3, seq: 1, snapshot: { operations: [theirs(1)] } })

  expect(session.state.page).not.toBe(first)
  expect(session.state.page).toMatchObject({ number: 3 })
  expect(session.state.page!.replica.present()).toEqual([{ replica: 9, counter: 1 }])
  // The old view is detached: what it submits now goes nowhere, and the new page reaches only a new view
  v.block()
  last().receive({ type: 'relayed', seq: 2, operation: theirs(2) })
  expect(last().messages()).toEqual([{ type: 'joinSession', version, rejoin: { replica: 2, seq: 0 } }])
  expect(v.received).toEqual([])
  expect(view(session).received).toEqual([theirs(2)])
})

test('a ping goes every 5 s, and a connection with no message from Editing within 10 s of a ping is closed and joined again', () => {
  const session = joined()
  const pings = () => last().sent.filter((message) => message.type === 'ping').length
  for (let second = 0; second < 60; second++) {
    vi.advanceTimersByTime(1000)
    if (second % 5 === 4) last().receive({ type: 'pong' })
  }
  expect(pings()).toBe(12)
  expect(sockets).toHaveLength(1)

  const silent = last()
  vi.advanceTimersByTime(14_999)
  expect(silent.closed).toBe(false)
  vi.advanceTimersByTime(1)
  expect(silent.closed).toBe(true)
  expect(session.state.status).toBe('reconnecting')
  vi.advanceTimersByTime(500)
  expect(sockets).toHaveLength(2)
  // What the dead socket reports later changes nothing
  silent.drop(CLOSE_CODES.forbidden)
  expect(session.state.status).toBe('reconnecting')
})

test('pings whose timers fire late, as in a tab in the background, do not count a connection that answers as dead', () => {
  const session = joined()
  const socket = last()
  // Chrome fires the timers of a tab in the background up to a minute late: the pings and their deadlines alike
  const schedule = globalThis.setTimeout
  vi.stubGlobal('setTimeout', (handler: () => void, wait = 0) => schedule(handler, wait + 55_000))
  try {
    let answered = 0
    for (let second = 0; second < 300; second++) {
      vi.advanceTimersByTime(1000)
      const pings = socket.sent.filter((message) => message.type === 'ping').length
      for (; answered < pings; answered++) socket.receive({ type: 'pong' })
    }
    expect(answered).toBeGreaterThan(3)
    expect(socket.closed).toBe(false)
    expect(session.state.status).toBe('joined')
  } finally {
    vi.unstubAllGlobals()
  }
})

test('a clock that steps back after the last message does not keep a silent connection alive', () => {
  const session = joined()
  vi.advanceTimersByTime(4000)
  last().receive({ type: 'pong' })
  vi.setSystemTime(Date.now() - 3_600_000)
  vi.advanceTimersByTime(11_000)
  expect(session.state.status).toBe('reconnecting')
})

test('the state tells once Editing answered a ping on the connection, and forgets it when the connection is lost', () => {
  const session = joined()
  expect(session.state.understood).toBe(false)
  vi.advanceTimersByTime(5000)
  last().receive({ type: 'pong' })
  expect(session.state.understood).toBe(true)
  last().drop()
  expect(session.state.understood).toBe(false)
})

test('a connection that does not open within 10 s is given up and tried again', () => {
  const session = start()
  vi.advanceTimersByTime(10_000)
  expect(sockets[0]!.closed).toBe(true)
  expect(session.state.status).toBe('reconnecting')
  vi.advanceTimersByTime(500)
  expect(sockets).toHaveLength(2)
})

test.each([
  [CLOSE_CODES.forbidden, 'forbidden'],
  [CLOSE_CODES.replaced, 'replaced'],
  [CLOSE_CODES.malformed, 'malformed'],
  [CLOSE_CODES.unsupportedVersion, 'unsupportedVersion'],
  [4999, 'malformed'],
] as const)('a close with %i ends the session for good: %s', (code, end) => {
  const session = joined()
  last().drop(code)
  vi.advanceTimersByTime(60_000)
  expect(session.state).toMatchObject({ status: 'ended', end })
  expect(sockets).toHaveLength(1)
})

test('a close with 1000 that the user did not ask for is joined again', () => {
  const session = joined()
  last().drop(1000)
  expect(session.state.status).toBe('reconnecting')
  vi.advanceTimersByTime(500)
  expect(sockets).toHaveLength(2)
})

test('Session Closed ends the session, and a message Editing does not speak ends it to reload', () => {
  const closed = joined()
  last().receive({ type: 'sessionClosed' })
  expect(closed.state).toMatchObject({ status: 'ended', end: 'closed' })
  expect(last().closed).toBe(true)

  const garbled = joined()
  last().onmessage?.({ data: '{"type":"later"}' })
  expect(garbled.state).toMatchObject({ status: 'ended', end: 'malformed' })
  vi.advanceTimersByTime(60_000)
  expect(sockets).toHaveLength(2)
})

test('leaving sends Leave session and lets Editing close the connection, which is then not joined again', () => {
  const session = joined()
  const socket = last()
  session.leave()
  expect(socket.messages().at(-1)).toEqual({ type: 'leaveSession' })
  expect(session.state).toMatchObject({ status: 'ended', end: 'left' })
  expect(socket.closed).toBe(false)
  vi.advanceTimersByTime(10_000)
  expect(socket.closed).toBe(true)
  expect(sockets).toHaveLength(1)

  const waiting = start()
  waiting.leave()
  expect(last().closed).toBe(true)
  expect(last().sent).toEqual([])
})

/** A session on a clock the test moves, whose renders happen at once unless `rendered` says otherwise, and the measures it took, in milliseconds. */
function measured({ rendered = (then: () => void) => then(), openedAt, hiddenAt }: { rendered?: (then: () => void) => void; openedAt?: number; hiddenAt?: () => number } = {}) {
  let clock = 1000
  const measures: [string, number][] = []
  const session = new Session(URL, {
    connect: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket as unknown as WebSocket
    },
    random: () => random,
    now: () => clock,
    rendered,
    openedAt,
    hiddenAt,
    measure: (measure, seconds) => measures.push([measure, Math.round(seconds * 1000)]),
  })
  return { session, measures, wait: (ms: number) => (clock += ms), now: () => clock }
}

test('the page accepts input once the view of the first join is attached, timed from the start of the session', () => {
  const { session, measures, wait } = measured()
  wait(40)
  last().open()
  wait(60)
  last().receive({ type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  wait(5)
  view(session)
  expect(measures).toEqual([['interactive', 105]])
  view(session)
  expect(measures).toHaveLength(1)
})

test('the page accepts input timed from when the user opened it, when the page says so', () => {
  const { session, measures, wait } = measured({ openedAt: 700 })
  last().open()
  last().receive({ type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  wait(5)
  view(session)
  expect(measures).toEqual([['interactive', 305]])
})

test('a keystroke is timed to its render and to the arrival of the ack of the last operation of its change, a change not typed not at all', () => {
  const { session, measures, wait, now } = measured()
  last().open()
  last().receive({ type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  const { handle, replica } = view(session)
  measures.length = 0
  const typedAt = now()
  wait(8)
  const typed: InsertBlock = { type: 'insertBlock', version, id: { replica: 2, counter: 1 }, at: replica.positionAfter(null), place: { parent: null, key: 'a0' }, content: { type: 'text' } }
  const char: InsertText = { type: 'insertText', version, id: { replica: 2, counter: 3 }, at: replica.positionAfter(null), text: 'x' }
  replica.apply(typed)
  handle.submit([typed, char], typedAt)
  wait(20)
  last().receive({ type: 'ack', id: typed.id, seq: 1 })
  wait(10)
  last().receive({ type: 'ack', id: char.id, seq: 3 })
  const pasted: InsertText = { type: 'insertText', version, id: { replica: 2, counter: 2 }, at: replica.positionAfter(typed.id), text: 'a' }
  replica.apply(pasted)
  handle.submit([pasted])
  wait(20)
  last().receive({ type: 'ack', id: pasted.id, seq: 4 })
  expect(measures).toEqual([['render', 8], ['ack', 38]])
})

test('the operation of another collaborator is timed from its arrival to its render, plus the last round trip', () => {
  const { session, measures, wait } = measured()
  last().open()
  wait(50)
  last().receive({ type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  const shown = view(session)
  measures.length = 0
  last().receive({ type: 'relayed', seq: 1, operation: theirs(1) })
  expect(measures).toEqual([['remoteRender', 50]])
  // Once an operation of the user has its ack, that round trip counts instead
  const mine = shown.block()
  wait(30)
  last().receive({ type: 'ack', id: mine.id, seq: 2 })
  measures.length = 0
  last().receive({ type: 'relayed', seq: 3, operation: theirs(2) })
  expect(measures).toEqual([['remoteRender', 30]])
})

test('the operation of another collaborator that the view shows later, as after a composition, is timed to when it shows', () => {
  const { session, measures, wait } = measured()
  last().open()
  wait(50)
  last().receive({ type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  let show: () => void = () => {}
  session.attach({ receive: (_, shown) => (show = shown), withdraw: () => {} })
  measures.length = 0
  last().receive({ type: 'relayed', seq: 1, operation: theirs(1) })

  expect(measures).toEqual([])
  wait(200)
  show()
  expect(measures).toEqual([['remoteRender', 250]])
})

test('an operation of another collaborator that the view fails to apply later ends the session, to reload', () => {
  const session = joined()
  let done: (error?: unknown) => void = () => {}
  session.attach({ receive: (_, then) => (done = then), withdraw: () => {} })
  last().receive({ type: 'relayed', seq: 1, operation: theirs(1) })
  expect(session.state.status).toBe('joined')

  done(new Error('not in the sequence'))
  expect(session.state).toMatchObject({ status: 'ended', end: 'malformed' })
})

test('nothing is measured for the operations that came while no view was attached, or for those taken back', () => {
  const { session, measures, wait } = measured()
  last().open()
  last().receive({ type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  last().receive({ type: 'relayed', seq: 1, operation: theirs(1) })
  expect(measures).toEqual([])
  const { block } = view(session)
  measures.length = 0
  const refused = block()
  wait(10)
  last().receive({ type: 'refused', ids: [refused.id], reason: 'invalid' })
  last().receive({ type: 'ack', id: refused.id, seq: 2 })
  expect(measures).toEqual([])
})

test('a keystroke whose change is taken back before the next frame is not timed to its render', () => {
  const frames: (() => void)[] = []
  const { session, measures } = measured({ rendered: (then) => frames.push(then) })
  last().open()
  last().receive({ type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  const { handle, replica } = view(session)
  frames.splice(0)
  const typed: InsertBlock = { type: 'insertBlock', version, id: { replica: 2, counter: 1 }, at: replica.positionAfter(null), place: { parent: null, key: 'a0' }, content: { type: 'text' } }
  replica.apply(typed)
  handle.submit([typed], 1000)
  last().receive({ type: 'refused', ids: [typed.id], reason: 'invalid' })
  frames.splice(0).forEach((then) => then())
  expect(measures).toEqual([])
})

test('the relays a resumed rejoin catches up on are not timed to their render, those after them are', () => {
  const { session, measures } = measured()
  last().open()
  last().receive({ type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  const v = view(session)
  last().drop()
  vi.advanceTimersByTime(500)
  last().open()
  last().receive({ type: 'sessionJoined', replica: 2, seq: 1 })
  measures.length = 0
  last().receive({ type: 'relayed', seq: 1, operation: theirs(1) })
  expect(measures).toEqual([])
  last().receive({ type: 'relayed', seq: 2, operation: theirs(2) })
  expect(measures.map(([measure]) => measure)).toEqual(['remoteRender'])
  expect(v.received).toEqual([theirs(1), theirs(2)])
})

test('a time that overlaps the tab being in the background is not measured, nor taken as the last round trip', () => {
  let hiddenAt = -Infinity
  const { session, measures, wait, now } = measured({ hiddenAt: () => hiddenAt })
  last().open()
  wait(40)
  last().receive({ type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  const { handle, replica } = view(session)
  measures.length = 0
  const typed: InsertBlock = { type: 'insertBlock', version, id: { replica: 2, counter: 1 }, at: replica.positionAfter(null), place: { parent: null, key: 'a0' }, content: { type: 'text' } }
  replica.apply(typed)
  handle.submit([typed], now())
  hiddenAt = Infinity
  wait(20_000)
  last().receive({ type: 'ack', id: typed.id, seq: 1 })
  hiddenAt = now()
  wait(1)
  last().receive({ type: 'relayed', seq: 2, operation: theirs(1) })
  expect(measures).toEqual([['render', 0], ['remoteRender', 40]])
})

test('nothing is timed to a frame that comes after its view was detached', () => {
  const frames: (() => void)[] = []
  const { session, measures } = measured({ rendered: (then) => frames.push(then) })
  last().open()
  last().receive({ type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  const { handle, replica } = view(session)
  const typed: InsertBlock = { type: 'insertBlock', version, id: { replica: 2, counter: 1 }, at: replica.positionAfter(null), place: { parent: null, key: 'a0' }, content: { type: 'text' } }
  replica.apply(typed)
  handle.submit([typed], 1000)
  last().receive({ type: 'relayed', seq: 1, operation: theirs(1) })
  handle.detach()
  frames.splice(0).forEach((then) => then())
  expect(measures).toEqual([])
  view(session)
  frames.splice(0).forEach((then) => then())
  expect(measures.map(([measure]) => measure)).toEqual(['interactive'])
})

test('no remote render is timed before a round trip is, and the page does not accept input while it joins again', () => {
  const frames: (() => void)[] = []
  let hiddenAt = Infinity
  const { session, measures } = measured({ rendered: (then) => frames.push(then), hiddenAt: () => hiddenAt })
  last().open()
  last().receive({ type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  hiddenAt = 0
  view(session)
  last().receive({ type: 'relayed', seq: 1, operation: theirs(1) })
  last().drop()
  frames.splice(0).forEach((then) => then())
  expect(measures).toEqual([])
})

test('the sub-page of a page block opens only while the replica shows the page block, once Editing acknowledged it, and not before a rejoin caught up with what it missed', () => {
  const sub = '5f7b9d1e-4a6c-4e8f-ab3d-3c5e7a9f1d85'
  const theirSub = '6a8c0e2f-5b7d-4f9a-8c4e-4d6f8b0a2e96'
  const theirPage: InsertBlock = { ...theirs(1), content: { type: 'pageBlock', subPage: theirSub } }
  const session = joined([theirPage])
  const v = view(session)
  expect(session.opens(theirSub)).toBe(true)
  expect(session.opens(sub)).toBe(false)

  const [mine] = v.change((id) => ({ type: 'insertBlock', version, id, at: v.replica.positionAfter(null), place: { parent: null, key: 'a1' }, content: { type: 'pageBlock', subPage: sub } }))
  expect(session.opens(sub)).toBe(false)
  last().receive({ type: 'ack', id: mine!.id, seq: 2 })
  expect(session.opens(sub)).toBe(true)

  // Another collaborator deletes their page block while the connection is down
  last().drop()
  expect(session.opens(theirSub)).toBe(false)
  vi.advanceTimersByTime(500)
  last().open()
  last().receive({ type: 'sessionJoined', replica: 2, seq: 3 })
  expect(session.opens(theirSub)).toBe(false)
  last().receive({ type: 'relayed', seq: 3, operation: { type: 'deleteBlock', version, id: { replica: 9, counter: 2 }, block: theirPage.id } })
  expect(session.opens(theirSub)).toBe(false)
  expect(session.opens(sub)).toBe(true)
})

test('no sub-page opens while a remote operation waits in the view, as during a composition, and once it applies only the page blocks still shown open', () => {
  const keptSub = '5f7b9d1e-4a6c-4e8f-ab3d-3c5e7a9f1d85'
  const goneSub = '6a8c0e2f-5b7d-4f9a-8c4e-4d6f8b0a2e96'
  const kept: InsertBlock = { ...theirs(1), content: { type: 'pageBlock', subPage: keptSub } }
  const gone: InsertBlock = { type: 'insertBlock', version, id: { replica: 9, counter: 2 }, at: { parent: kept.id, side: 'right' }, place: { parent: null, key: 'a1' }, content: { type: 'pageBlock', subPage: goneSub } }
  const session = joined([kept, gone])
  const replica = session.state.page!.replica
  const held: { operations: readonly Operation[]; done: (error?: unknown) => void }[] = []
  session.attach({
    receive: (operations, done) => held.push({ operations, done }),
    withdraw: () => {},
  })
  expect(session.opens(keptSub)).toBe(true)
  expect(session.opens(goneSub)).toBe(true)

  // Another collaborator deletes `gone`, while the view holds the operation during a composition
  last().receive({ type: 'relayed', seq: 3, operation: { type: 'deleteBlock', version, id: { replica: 9, counter: 3 }, block: gone.id } })
  expect(session.opens(goneSub)).toBe(false)
  expect(session.opens(keptSub)).toBe(false)

  for (const { operations, done } of held.splice(0)) {
    operations.forEach((operation) => replica.apply(operation))
    done()
  }
  expect(session.opens(goneSub)).toBe(false)
  expect(session.opens(keptSub)).toBe(true)
})

test('an operation that arrived before the view attached holds opening a sub-page until applied and ends the session if it fails, while a late error from an old view after a new snapshot is ignored', () => {
  const sub = '5f7b9d1e-4a6c-4e8f-ab3d-3c5e7a9f1d85'
  const pageBlock: InsertBlock = { ...theirs(1), content: { type: 'pageBlock', subPage: sub } }
  const session = joined([pageBlock])
  last().receive({ type: 'relayed', seq: 2, operation: theirs(2) })
  expect(session.opens(sub)).toBe(false)

  let firstDone: (error?: unknown) => void = () => {}
  session.attach({ receive: (_, done) => (firstDone = done), withdraw: () => {} })
  expect(session.opens(sub)).toBe(false)

  // The connection drops and rejoins from a new snapshot before the old view finishes
  last().drop()
  vi.advanceTimersByTime(500)
  last().open()
  last().receive({ type: 'sessionJoined', replica: 3, seq: 2, snapshot: { operations: [pageBlock] } })
  firstDone(new Error('old replica'))
  expect(session.state.status).toBe('joined')
  expect(session.opens(sub)).toBe(true)

  // A waiting operation that fails once the view attaches ends the session as malformed
  last().receive({ type: 'relayed', seq: 3, operation: theirs(3) })
  session.attach({ receive: (_, done) => done(new Error('not in the sequence')), withdraw: () => {} })
  expect(session.state).toMatchObject({ status: 'ended', end: 'malformed' })
})
