// The smoke test of an installation, through its HTTPS entry point: a new user registers, signs in and opens the root page of their
// first workspace, as the web client does. Run it once install.sh has finished, with GOTION_URL and the certificate of the tls Secret
// in NODE_EXTRA_CA_CERTS (deploy/README.md)
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { call, closeSessions, eventually, rootPage, session, user } from '../compose/tests/system.mjs'

const WAIT = 30_000

/** Polls `check` as `eventually` does, and fails once `WAIT` has passed even while a request is still waiting for its answer. */
const within = (what, check) => Promise.race([eventually(what, check, WAIT), sleep(WAIT, undefined, { ref: false }).then(() => assert.fail(`${what} within ${WAIT} ms`))])

after(closeSessions)

// A request that hangs before the waits below fails the test too
test('a new user opens the root page of their first workspace', { timeout: 90_000 }, async () => {
  const someone = await user('smoke')
  // Policies create the first workspace, then its root page, after the registration has answered
  const workspace = await within('the first workspace', async () => JSON.parse((await call(someone, 'GET', '/v1/directory')).body).workspaces[0]?.workspaceId)
  const page = await within('the root page', () => rootPage(someone, workspace))
  const opened = session(someone, page)
  await opened.joined()
  assert.equal(opened.closed, undefined, `the session closed: ${JSON.stringify(opened.closed)}`)
})
