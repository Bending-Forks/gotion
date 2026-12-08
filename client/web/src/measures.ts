// Like the session, it imports nothing of the browser or of the generated types, since a test of Editing runs it on Node.js
import type { ClientMeasure } from './session.ts'

type Measure = { measure: ClientMeasure; seconds: number }
type Measures = { measures: Measure[] }

/** At most this many measures go in one request, and they leave as soon as this many wait. */
const BATCH = 100
/** The longest time Editing takes, in seconds: a longer one is sent as this. */
const LONGEST = 60

/**
 * The measures of a page on their way to Editing, through the gateway and off the WebSocket of the session, so they
 * never delay the operations they time. They leave every `every` milliseconds, when a batch is full and at `stop`; a
 * request that fails is dropped, since a lost measure costs less than one more request on the way of the page.
 */
export class MeasureSender {
  readonly #path: string
  readonly #post: (path: string, body: Measures) => Promise<unknown>
  readonly #timer: ReturnType<typeof setInterval>
  #waiting: Measure[] = []

  constructor(pageId: string, { every = 10_000, post = send }: { every?: number; post?: (path: string, body: Measures) => Promise<unknown> } = {}) {
    this.#path = `/v1/pages/${pageId}/measures`
    this.#post = post
    this.#timer = setInterval(() => this.#flush(), every)
  }

  readonly record = (measure: ClientMeasure, seconds: number): void => {
    this.#waiting.push({ measure, seconds: Math.min(seconds, LONGEST) })
    if (this.#waiting.length >= BATCH) {
      this.#flush()
    }
  }

  /** Sends what waits and stops. */
  stop(): void {
    clearInterval(this.#timer)
    this.#flush()
  }

  #flush(): void {
    while (this.#waiting.length > 0) {
      this.#post(this.#path, { measures: this.#waiting.splice(0, BATCH) }).catch(() => {})
    }
  }
}

// keepalive: the last batch leaves with the page, even when the tab closes
function send(path: string, body: Measures): Promise<Response> {
  return fetch(path, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}
