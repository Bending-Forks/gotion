// Shared helpers for the tests that run against the whole system through the gateway: those of deploy/compose/ and the smoke test of deploy/kubernetes/.
import assert from 'node:assert/strict'
import { execFile as execFileCallback, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFile = promisify(execFileCallback)
export const COMPOSE_DIR = `${dirname(fileURLToPath(import.meta.url))}/..`
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const URL = process.env.GOTION_URL ?? 'http://localhost:8080'
export const FORBIDDEN = 4403
export const VERSION = 2

/** Validates that `id` is a UUID before interpolating it into SQL. */
export function uuid(id) {
  assert.match(String(id), UUID, `expected UUID, got ${id}`)
  return String(id).toLowerCase()
}

/** Formats a non-empty list of UUIDs for a SQL `IN (...)` clause. */
export function uuidList(ids) {
  assert.ok(ids.length > 0, 'expected at least one UUID')
  return ids.map((id) => `'${uuid(id)}'`).join(', ')
}

/** Registers and signs in a new user: their id, their credentials and their sign-in cookie. */
export async function user(name) {
  const credentials = { email: `${name}-${randomUUID()}@example.com`, password: 'a long enough password' }
  const registered = await fetch(`${URL}/v1/users`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
  assert.equal(registered.status, 201, `register ${name}`)
  const { userId } = await registered.json()
  const signedIn = await fetch(`${URL}/v1/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
  assert.equal(signedIn.status, 204, `sign in ${name}`)
  const cookie = signedIn.headers.getSetCookie().map((set) => set.split(';')[0]).join('; ')
  return { name, id: userId, email: credentials.email, password: credentials.password, cookie }
}

/** A request of `who` to the gateway: its status, content type and body, as bytes in hexadecimal and as text. */
export async function call(who, method, path, body) {
  const response = await fetch(`${URL}${path}`, {
    method,
    headers: { Cookie: who.cookie, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const bytes = Buffer.from(await response.arrayBuffer())
  return { status: response.status, type: response.headers.get('Content-Type'), bytes: bytes.toString('hex'), body: bytes.toString('utf8') }
}

/** Polls `check` until it returns a truthy value, or fails after `within` ms. */
export async function eventually(what, check, within = 30_000) {
  const until = Date.now() + within
  for (;;) {
    const found = await check()
    if (found) return found
    if (Date.now() > until) assert.fail(`${what} within ${within} ms`)
    await sleep(100)
  }
}

/** Runs `docker compose` in `deploy/compose/`, inheriting `COMPOSE_PROJECT_NAME` and other environment variables. */
export async function compose(...args) {
  const { stdout } = await execFile('docker', ['compose', ...args], { cwd: COMPOSE_DIR, encoding: 'utf8' })
  return stdout.trim()
}

/** Runs a SQL query on `<service>-db` and returns its trimmed stdout. */
export function query(service, sql) {
  return compose('exec', '-T', `${service}-db`, 'psql', '-U', service, '-d', service, '-tAc', sql)
}

const stopped = new Set()

/** Stops a service container of the Compose instance; optional `timeout` bounds the SIGTERM wait before SIGKILL. */
export async function stop(service, timeout) {
  stopped.add(service)
  await compose('stop', ...(timeout === undefined ? [] : ['-t', String(timeout)]), service)
}

/** Holds a PostgreSQL `FOR UPDATE` lock on a row of `pages` in `editing-db` until `release()` is called, returning `{ pid, release }`. */
export function holdPageLock(page, timeout = 10_000) {
  const proc = spawn('docker', ['compose', 'exec', '-T', 'editing-db', 'psql', '-U', 'editing', '-d', 'editing', '-v', 'ON_ERROR_STOP=1', '-tA'], {
    cwd: COMPOSE_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let out = ''
  let err = ''
  let pid
  let timer
  const locked = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out locking page ${page} after ${timeout} ms: ${err || out}`)), timeout)
    const done = (fn, value) => {
      clearTimeout(timer)
      fn(value)
    }
    proc.stdout.on('data', (chunk) => {
      out += chunk
      const pidMatch = out.match(/^PID:(\d+)$/m)
      if (pidMatch) pid = Number(pidMatch[1])
      const lockMatch = out.match(/^LOCKED:(\d+)$/m)
      if (!lockMatch) return
      const rows = Number(lockMatch[1])
      if (rows !== 1) return done(reject, new Error(`page ${page} not found in pages (${rows} rows locked)`))
      if (!Number.isInteger(pid) || pid <= 0) return done(reject, new Error(`missing backend PID while locking page ${page}: ${out}`))
      done(resolve, pid)
    })
    proc.stderr.on('data', (chunk) => {
      err += chunk
    })
    proc.once('error', (e) => done(reject, e))
    proc.once('exit', (code) => done(reject, new Error(`lock holder exited (${code}): ${err || out}`)))
  })
  proc.stdin.write(`BEGIN;\nSELECT 'PID:' || pg_backend_pid();\nSELECT 'LOCKED:' || count(*) FROM (SELECT id FROM pages WHERE id = '${uuid(page)}' FOR UPDATE) locked;\n`)
  let released = false
  const release = async () => {
    if (released) return
    released = true
    clearTimeout(timer)
    if (proc.exitCode !== null) return
    const closed = new Promise((resolve) => proc.once('exit', resolve))
    try {
      proc.stdin.end('ROLLBACK;\n\\q\n')
    } catch {
      proc.kill()
    }
    await Promise.race([closed, sleep(5_000).then(() => proc.kill())])
  }
  return locked.then((holderPid) => ({ pid: holderPid, release }), async (e) => {
    await release()
    throw e
  })
}

/** Starts a service container and waits until its `/health/ready` answers 200 through the Compose network. */
export async function start(service, within = 90_000) {
  await compose('start', service)
  await eventually(`${service} is ready`, async () => {
    try {
      await compose('exec', '-T', 'web', 'wget', '-T', '5', '-qO', '/dev/null', `http://${service}:8080/health/ready`)
      return true
    } catch {
      return false
    }
  }, within)
  stopped.delete(service)
}

/** Starts every service that `stop` left stopped, so a failed test never leaves the system broken for the next file. */
export async function startAllStopped() {
  for (const service of [...stopped]) await start(service)
}

/** Invites `member` to `workspace` as `role` and has them accept. */
export async function joinWorkspace(admin, workspace, member, role) {
  const invited = await call(admin, 'POST', `/v1/workspaces/${workspace}/invitations`, { email: member.email, role })
  assert.equal(invited.status, 201, invited.body)
  const accepted = await call(member, 'POST', `/v1/workspaces/${workspace}/invitations/${member.id}/accept`)
  assert.equal(accepted.status, 204, accepted.body)
}

/** The pages of `workspace` from its page tree, or `undefined` if the request did not return 200. */
export async function pageTree(who, workspace) {
  const tree = await call(who, 'GET', `/v1/workspaces/${workspace}/pages`)
  return tree.status === 200 ? JSON.parse(tree.body).pages : undefined
}

/** The root page of `workspace` in its page tree, as `who` reads it: the page with no parent. */
export async function rootPage(who, workspace) {
  return (await pageTree(who, workspace))?.find((p) => p.parentId === undefined)?.pageId
}

/** A text block at the top of the page, made by `replica` with `counter`. */
export const textBlock = (replica, counter, key = 'a0') => ({
  type: 'insertBlock',
  version: VERSION,
  id: { replica, counter },
  at: { parent: null, side: 'right' },
  place: { parent: null, key },
  content: { type: 'text' },
})

const sockets = []

/** Closes every WebSocket opened through `session`. */
export function closeSessions() {
  for (const socket of sockets) socket.close()
  sockets.length = 0
}

/** The session of `who` on `page`: the messages it got, how it closed, and how to send. */
export function session(who, page) {
  const socket = new WebSocket(`${URL.replace(/^http/, 'ws')}/v1/pages/${page}/session`, { headers: { Cookie: who.cookie, Origin: URL } })
  sockets.push(socket)
  const messages = []
  const opened = { messages, closed: undefined, replica: undefined, counter: 0 }
  socket.onopen = () => socket.send(JSON.stringify({ type: 'joinSession', version: VERSION }))
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data))
    message.at = Date.now()
    messages.push(message)
    if (message.type === 'sessionJoined') opened.replica = message.replica
  }
  socket.onclose = (event) => (opened.closed = { code: event.code, reason: event.reason, at: Date.now() })
  opened.joined = () => eventually(`${who.name} joins`, () => opened.replica !== undefined || opened.closed)
  opened.ended = (within = 30_000) => eventually(`${who.name} is closed`, () => opened.closed, within)
  /** Submits an operation (a new text block by default) and resolves with its ack, refusal, or close. */
  opened.submit = (makeOperation = (replica, counter) => textBlock(replica, counter)) => {
    const operation = makeOperation(opened.replica, ++opened.counter)
    socket.send(JSON.stringify({ type: 'submitEdit', operation }))
    const same = (id) => id.replica === operation.id.replica && id.counter === operation.id.counter
    return eventually(`an answer to ${who.name}`, () => opened.closed ?? messages.find((m) => (m.type === 'ack' && same(m.id)) || (m.type === 'refused' && m.ids.some(same))))
  }
  /** Sends Leave session and waits for the socket to close. */
  opened.leave = async () => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'leaveSession' }))
    return opened.ended()
  }
  opened.close = () => socket.close()
  return opened
}
