// Checks a backup of backup.sh restored on a clean installation, as the install job of the CI does (deploy/README.md), through the HTTPS
// entry point in GOTION_URL with the certificate of the tls Secret in NODE_EXTRA_CA_CERTS. `seed <file>` writes data that each of the
// five services keeps and saves in <file> who can read it; `read <file>` checks that they still read it and prints what they read, to
// compare before the backup and after the restore.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { URL, call, closeSessions, eventually, joinWorkspace, rootPage, session, user } from '../../compose/tests/system.mjs'

// The password that user() gives every user
const PASSWORD = 'a long enough password'

async function seed(file) {
  const owner = await user('backup')
  const member = await user('backup-member')
  const workspace = await eventually('the first workspace', async () => JSON.parse((await call(owner, 'GET', '/v1/directory')).body).workspaces[0]?.workspaceId)
  const page = await eventually('the root page', () => rootPage(owner, workspace))
  await joinWorkspace(owner, workspace, member, 'Editor')
  const opened = session(owner, page)
  await opened.joined()
  assert.equal((await opened.submit()).type, 'ack')
  await opened.leave()
  const thread = await call(owner, 'POST', `/v1/pages/${page}/threads`, { text: 'kept by the backup' })
  assert.equal(thread.status, 201, thread.body)
  // Notification raises it from an event, after the invitation has answered
  await eventually('the notification of the invitation', async () => JSON.parse((await call(member, 'GET', '/v1/notifications')).body).notifications.length > 0)
  writeFileSync(file, JSON.stringify({ owner: owner.email, member: member.email, workspace, page }))
}

async function signIn(email) {
  const signedIn = await fetch(`${URL}/v1/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: PASSWORD }) })
  assert.equal(signedIn.status, 204, `sign in ${email}`)
  return { name: email, cookie: signedIn.headers.getSetCookie().map((set) => set.split(';')[0]).join('; ') }
}

async function read(file) {
  const { owner, member, workspace, page } = JSON.parse(readFileSync(file, 'utf8'))
  const [ownerIn, memberIn] = [await signIn(owner), await signIn(member)]
  const get = async (who, path) => {
    const answer = await call(who, 'GET', path)
    assert.equal(answer.status, 200, `${path}: ${answer.body}`)
    return JSON.parse(answer.body)
  }
  const opened = session(ownerIn, page)
  await opened.joined()
  const joined = opened.messages.find((m) => m.type === 'sessionJoined')
  assert.ok(joined, `the session closed: ${JSON.stringify(opened.closed)}`)
  await opened.leave()
  closeSessions()
  const data = {
    directory: await get(ownerIn, '/v1/directory'),
    members: await get(ownerIn, `/v1/workspaces/${workspace}/members`),
    pages: await get(ownerIn, `/v1/workspaces/${workspace}/pages`),
    page: { seq: joined.seq, snapshot: joined.snapshot },
    threads: await get(ownerIn, `/v1/pages/${page}/threads`),
    notifications: await get(memberIn, '/v1/notifications'),
  }
  // What seed wrote, so that two reads that both lost it do not compare equal
  assert.equal(data.members.members.length, 2, 'the two members')
  assert.ok(data.page.snapshot?.operations.length > 0, 'the block of the page')
  assert.equal(data.threads.threads.length, 1, 'the thread')
  assert.ok(data.notifications.notifications.length > 0, 'the notification of the invitation')
  console.log(JSON.stringify(data, null, 2))
}

const [command, file] = process.argv.slice(2)
assert.ok(['seed', 'read'].includes(command) && file, 'usage: restore.mjs seed|read <file>')
await (command === 'seed' ? seed(file) : read(file))
