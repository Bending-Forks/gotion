// The authorization matrix of the roles, against the whole system of this folder through the gateway: every command of
// the table of roles for an Admin, an Editor, a Viewer and a user who is no member; for that user the answers on a
// workspace and a page that exist, compared byte for byte with those on ones that do not; and a member removed, or made
// a Viewer, while editing, with the time from the change in Membership until Editing refuses them. Discussion answers the
// threads of a page a user may not read as those of a page with none, which the comparison takes as denied.
// Run it once the system is up: GOTION_URL=http://localhost:8080 node --test --test-concurrency=1 "tests/*.test.mjs" from this folder (README).
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { call, closeSessions, eventually, FORBIDDEN, joinWorkspace, query, rootPage, session, user, uuid } from './system.mjs'

/**
 * How long a member who is removed or made a Viewer may still edit, in milliseconds, at the 99th percentile: one run
 * gives one sample, so the test reports the time and flags it past the bound, and fails only past `GIVE_UP`, when the
 * change never reached Editing.
 */
const BOUND = 1_000
const GIVE_UP = 30_000

function report(t, what, lag) {
  t.diagnostic(`${what} after ${lag} ms${lag > BOUND ? `, past the ${BOUND} ms of the scenario` : ''}`)
}

// Editing asks Membership when its copy of the roles has no row, so a change is timed only once the copy has the member, or it would not go through the events
const copied = (member) => eventually(`the copy of the roles of Editing has ${member.name}`, async () => (await query('editing', `SELECT access FROM accesses WHERE workspace_id = '${uuid(workspace)}' AND user_id = '${uuid(member.id)}'`)) === 'change')

// Every socket closes with the test, also after a failure, so none keeps the process alive
after(closeSessions)

const admin = await user('admin')
const [editor, viewer, outsider, extra, removed, demoted] = await Promise.all(['editor', 'viewer', 'outsider', 'extra', 'removed', 'demoted'].map(user))
// The first workspace of the Admin, which a policy creates on registration
const workspace = await eventually('the first workspace', async () => JSON.parse((await call(admin, 'GET', '/v1/directory')).body).workspaces[0]?.workspaceId)
// A policy creates the root page once Workspace Created reaches Editing
const page = await eventually('the root page', () => rootPage(admin, workspace))

const join = (member, role) => joinWorkspace(admin, workspace, member, role)
await join(editor, 'Editor')
await join(viewer, 'Viewer')
await join(removed, 'Editor')
await join(demoted, 'Editor')

const members = { Admin: admin, Editor: editor, Viewer: viewer }
// A thread on the page, which no one but a member may see
const posted = await call(admin, 'POST', `/v1/pages/${page}/threads`, { text: 'Only for members' })
assert.equal(posted.status, 201, posted.body)
const thread = JSON.parse(posted.body).threadId

test('only an Admin renames the workspace', async () => {
  for (const [role, who] of Object.entries(members)) {
    const answer = await call(who, 'PATCH', `/v1/workspaces/${workspace}`, { name: `Renamed by ${role}` })
    assert.equal(answer.status, role === 'Admin' ? 204 : 403, role)
  }
})

test('only an Admin deletes a workspace', async () => {
  for (const who of [editor, viewer]) assert.equal((await call(who, 'DELETE', `/v1/workspaces/${workspace}`)).status, 403, who.name)
  const created = await call(admin, 'POST', '/v1/workspaces', { name: 'To delete' })
  assert.equal(created.status, 201, created.body)
  const { workspaceId } = JSON.parse(created.body)
  // Membership makes the creator its Admin once Workspace Created reaches it
  await eventually('the Admin deletes the new workspace', async () => (await call(admin, 'DELETE', `/v1/workspaces/${workspaceId}`)).status === 204)
})

test('only an Admin invites, changes a role and removes a member', async () => {
  for (const who of [editor, viewer]) {
    assert.equal((await call(who, 'POST', `/v1/workspaces/${workspace}/invitations`, { email: extra.email, role: 'Viewer' })).status, 403, `${who.name} invites`)
    assert.equal((await call(who, 'PUT', `/v1/workspaces/${workspace}/members/${viewer.id}/role`, { role: 'Editor' })).status, 403, `${who.name} changes a role`)
    assert.equal((await call(who, 'DELETE', `/v1/workspaces/${workspace}/members/${viewer.id}`)).status, 403, `${who.name} removes`)
  }
  await join(extra, 'Viewer')
  assert.equal((await call(admin, 'PUT', `/v1/workspaces/${workspace}/members/${extra.id}/role`, { role: 'Editor' })).status, 204)
  assert.equal((await call(admin, 'DELETE', `/v1/workspaces/${workspace}/members/${extra.id}`)).status, 204)
})

test('every role reads the page tree of the workspace, with its root page', async () => {
  for (const [role, who] of Object.entries(members)) assert.equal(await rootPage(who, workspace), page, role)
})

test('only an Admin exports the workspace and the download leaves the main workspace and the open session alone', async (t) => {
  const created = await call(admin, 'POST', '/v1/workspaces', { name: 'Keep as main' })
  assert.equal(created.status, 201)
  const other = JSON.parse(created.body).workspaceId
  await eventually('a different main workspace', async () => (await call(admin, 'POST', `/v1/workspaces/${other}/open`)).status === 204)
  const opened = session(editor, page)
  t.after(() => opened.close())
  await opened.joined()
  for (const [role, who] of Object.entries(members)) {
    const answer = await call(who, 'GET', `/v1/workspaces/${workspace}/export`)
    assert.equal(answer.status, role === 'Admin' ? 200 : 403, role)
    assert.equal(answer.type?.split(';')[0], role === 'Admin' ? 'application/zip' : 'application/problem+json', role)
  }
  const { workspaces } = JSON.parse((await call(admin, 'GET', '/v1/directory')).body)
  assert.equal(workspaces.find(w => w.main)?.workspaceId, other)
  assert.equal((await opened.submit()).type, 'ack')
})

test('an Admin and an Editor set the metadata of a page, a Viewer does not', async () => {
  for (const [role, who] of Object.entries(members)) {
    const answer = await call(who, 'PUT', `/v1/pages/${page}/metadata`, { title: `Titled by ${role}` })
    assert.equal(answer.status, role === 'Viewer' ? 403 : 204, `${role}: ${answer.body}`)
  }
})

test('every role joins the session of a page, and only an Admin and an Editor submit an edit', async () => {
  for (const [role, who] of Object.entries(members)) {
    const opened = session(who, page)
    await opened.joined()
    assert.equal(opened.closed, undefined, `${role} joins`)
    const answer = await opened.submit()
    assert.equal(answer.type, role === 'Viewer' ? 'refused' : 'ack', role)
    if (role === 'Viewer') assert.equal(answer.reason, 'forbidden')
    opened.close()
  }
})

test('for a user who is no member, a workspace and a page answer every command as ones that do not exist, byte for byte', async () => {
  const commands = (w, p, t) => [
    ['PATCH', `/v1/workspaces/${w}`, { name: 'Taken' }],
    ['DELETE', `/v1/workspaces/${w}`],
    ['POST', `/v1/workspaces/${w}/open`],
    ['GET', `/v1/workspaces/${w}/members`],
    ['GET', `/v1/workspaces/${w}/invitations`],
    ['POST', `/v1/workspaces/${w}/invitations`, { email: extra.email, role: 'Admin' }],
    ['PUT', `/v1/workspaces/${w}/members/${admin.id}/role`, { role: 'Viewer' }],
    ['DELETE', `/v1/workspaces/${w}/members/${admin.id}`],
    ['POST', `/v1/workspaces/${w}/leave`],
    ['GET', `/v1/workspaces/${w}/pages`],
    ['GET', `/v1/workspaces/${w}/export`],
    ['PUT', `/v1/pages/${p}/metadata`, { title: 'Taken' }],
    ['GET', `/v1/pages/${p}/threads`],
    ['POST', `/v1/pages/${p}/threads`, { text: 'Taken' }],
    ['POST', `/v1/threads/${t}/comments`, { text: 'Taken' }],
    ['POST', `/v1/threads/${t}/resolve`],
  ]
  const missing = commands(randomUUID(), randomUUID(), randomUUID())
  const failures = []
  for (const [i, [method, path, body]] of commands(workspace, page, thread).entries()) {
    const existing = await call(outsider, method, path, body)
    const [, missingPath] = missing[i]
    const none = await call(outsider, method, missingPath, body)
    // Discussion answers the threads of a page the user may not read as those of a page with none, every other command a 404 Problem
    const listed = method === 'GET' && path.endsWith('/threads')
    const denied = listed
      ? existing.status === 200 && existing.body.trim() === '{"threads":[]}'
      : existing.status === 404 && existing.type?.startsWith('application/problem+json')
    if (!denied || existing.status !== none.status || existing.type !== none.type || existing.bytes !== none.bytes) failures.push(`${method} ${path}: ${JSON.stringify(existing)} against ${JSON.stringify(none)}`)
  }
  assert.deepEqual(failures, [])
  const real = session(outsider, page)
  const none = session(outsider, randomUUID())
  const [a, b] = [await real.ended(), await none.ended()]
  assert.deepEqual([a.code, a.reason], [FORBIDDEN, ''])
  assert.deepEqual([b.code, b.reason], [a.code, a.reason])
  assert.deepEqual([real.messages, none.messages], [[], []])
})

test('a member reads the profiles of the other members, a user who is no member of the workspace only their own', async () => {
  const profiles = async (who, ...others) =>
    JSON.parse((await call(who, 'GET', `/v1/users?${others.map((o) => `userId=${o.id}`).join('&')}`)).body).profiles.map((p) => p.email).sort()
  assert.deepEqual(await profiles(viewer, admin, editor, outsider), [admin.email, editor.email].sort())
  assert.deepEqual(await profiles(outsider, admin, outsider), [outsider.email])
})

test('a member removed while editing leaves the session, with the time from the change in Membership, and gets no operation after', async (t) => {
  await copied(removed)
  const opened = session(removed, page)
  await opened.joined()
  assert.equal((await opened.submit()).type, 'ack')
  const changed = Date.now()
  assert.equal((await call(admin, 'DELETE', `/v1/workspaces/${workspace}/members/${removed.id}`)).status, 204)
  const closed = await eventually('the removed member is closed', () => opened.closed, GIVE_UP)
  report(t, `removed member closed with ${closed.code}`, closed.at - changed)
  assert.equal(closed.code, FORBIDDEN)
  assert.ok(closed.at - changed <= GIVE_UP, `closed ${closed.at - changed} ms after the change`)
  // The others go on editing, and the removed member gets none of it nor joins again
  const other = session(editor, page)
  await other.joined()
  assert.equal((await other.submit()).type, 'ack')
  other.close()
  assert.ok(opened.messages.every((m) => m.at <= closed.at))
  const again = session(removed, page)
  assert.equal((await again.ended()).code, FORBIDDEN)
  assert.equal((await call(removed, 'PUT', `/v1/pages/${page}/metadata`, { title: 'Back' })).status, 404)
})

test('a member made a Viewer while editing has their edits refused, with the time from the change in Membership', async (t) => {
  await copied(demoted)
  const opened = session(demoted, page)
  await opened.joined()
  assert.equal((await opened.submit()).type, 'ack')
  const changed = Date.now()
  assert.equal((await call(admin, 'PUT', `/v1/workspaces/${workspace}/members/${demoted.id}/role`, { role: 'Viewer' })).status, 204)
  let answer
  do answer = await opened.submit()
  while (answer.type === 'ack' && Date.now() - changed <= GIVE_UP)
  const lag = answer.at - changed
  report(t, 'member made a Viewer refused', lag)
  assert.equal(answer.type, 'refused', `still editing ${lag} ms after the change`)
  assert.ok(lag <= GIVE_UP, `refused ${lag} ms after the change`)
  assert.equal(answer.reason, 'forbidden')
  assert.equal((await call(demoted, 'PUT', `/v1/pages/${page}/metadata`, { title: 'Still' })).status, 403)
  opened.close()
})

test('every role leaves the workspace, the last Admin once another Admin is there', async () => {
  const outside = await call(outsider, 'POST', `/v1/workspaces/${workspace}/leave`)
  assert.equal(outside.status, 404)
  assert.equal((await call(admin, 'POST', `/v1/workspaces/${workspace}/leave`)).status, 409)
  for (const who of [viewer, editor]) assert.equal((await call(who, 'POST', `/v1/workspaces/${workspace}/leave`)).status, 204, who.name)
  assert.equal((await call(admin, 'PUT', `/v1/workspaces/${workspace}/members/${demoted.id}/role`, { role: 'Admin' })).status, 204)
  assert.equal((await call(admin, 'POST', `/v1/workspaces/${workspace}/leave`)).status, 204)
})
