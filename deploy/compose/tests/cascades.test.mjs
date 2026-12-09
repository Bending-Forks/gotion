// Integration tests of the cross-service event cascades against the whole system of this folder through the gateway:
// Workspace Created creates membership and root page; Workspace Deleted deletes membership, invitations, root page,
// sub-pages, page content and threads, and clears the main workspace of every member; Page Deleted deletes threads and,
// in Editing itself through its editing-pages group, closes the session of the page with Session Closed, deletes each
// sub-page with a Page Deleted of its own down the tree, and drops the content of the page. Each cascade is also run
// with a consumer service stopped and restarted mid-cascade, Editing included.
// Run once the system is up: GOTION_URL=http://localhost:8080 node --test --test-concurrency=1 "tests/*.test.mjs" from this folder.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import {
  call,
  closeSessions,
  eventually,
  FORBIDDEN,
  holdPageLock,
  joinWorkspace,
  pageTree,
  query,
  rootPage,
  session,
  start,
  startAllStopped,
  stop,
  textBlock,
  user,
  uuid,
  uuidList,
  VERSION,
} from './system.mjs'

const RECOVERY = 60_000
const UNCLEAN_RECOVERY = 90_000
const NO_MAIN = 'none'

// Always close open sockets and start any stopped service, so a failure leaves the system healthy for the next file
after(async () => {
  closeSessions()
  await startAllStopped()
})

async function count(service, sql) {
  const out = await query(service, sql)
  assert.match(out, /^\d+$/, `expected integer count from ${service}-db, got ${JSON.stringify(out)}`)
  return Number(out)
}

async function createWorkspace(owner, name) {
  const created = await call(owner, 'POST', '/v1/workspaces', { name })
  assert.equal(created.status, 201, created.body)
  return JSON.parse(created.body).workspaceId
}

async function openWorkspace(who, workspace) {
  const opened = await call(who, 'POST', `/v1/workspaces/${workspace}/open`)
  assert.equal(opened.status, 204, opened.body)
}

async function insertText(s, key = 'a0') {
  let id
  const answer = await s.submit((replica, counter) => {
    id = { replica, counter }
    return textBlock(replica, counter, key)
  })
  assert.equal(answer.type, 'ack', `insert text: ${JSON.stringify(answer)}`)
  return id
}

async function insertPageBlock(s, key) {
  const subPage = randomUUID()
  let blockId
  const answer = await s.submit((replica, counter) => {
    blockId = { replica, counter }
    return {
      type: 'insertBlock',
      version: VERSION,
      id: blockId,
      at: { parent: null, side: 'right' },
      place: { parent: null, key },
      content: { type: 'pageBlock', subPage },
    }
  })
  assert.equal(answer.type, 'ack', `insert pageBlock: ${JSON.stringify(answer)}`)
  return { blockId, pageId: subPage }
}

async function deleteBlock(s, block) {
  const answer = await s.submit((replica, counter) => ({
    type: 'deleteBlock',
    version: VERSION,
    id: { replica, counter },
    block,
  }))
  assert.equal(answer.type, 'ack', `deleteBlock: ${JSON.stringify(answer)}`)
}

async function openThread(who, page, text, blockId) {
  const posted = await call(who, 'POST', `/v1/pages/${page}/threads`, blockId ? { text, blockId } : { text })
  assert.equal(posted.status, 201, posted.body)
  return JSON.parse(posted.body).threadId
}

async function threadsOf(who, page) {
  const listed = await call(who, 'GET', `/v1/pages/${page}/threads`)
  assert.equal(listed.status, 200, listed.body)
  return JSON.parse(listed.body).threads
}

/** Inserts a text block (and optional page blocks) into `page`, leaves so Editing writes its snapshot, and opens page and block threads. */
async function populatePage(who, page, subKeys = []) {
  const s = session(who, page)
  await s.joined()
  assert.equal(s.closed, undefined, `join ${page}`)
  const blockId = await insertText(s, 'a0')
  const children = []
  for (const key of subKeys) children.push(await insertPageBlock(s, key))
  await s.leave()
  await eventually(`snapshot written for ${page}`, async () => (await count('editing', `SELECT count(*) FROM page_snapshots WHERE page_id = '${uuid(page)}'`)) === 1)
  const pageThread = await openThread(who, page, `Page thread on ${page}`)
  const blockThread = await openThread(who, page, `Block thread on ${page}`, blockId)
  return { blockId, children, threads: [pageThread, blockThread] }
}

/** Total rows left across the page content tables of Editing for `pages`. */
async function contentRows(pages) {
  const list = uuidList(pages)
  const [log, replicas, snapshots, parts] = await Promise.all([
    count('editing', `SELECT count(*) FROM session_log WHERE page_id IN (${list})`),
    count('editing', `SELECT count(*) FROM replicas WHERE page_id IN (${list})`),
    count('editing', `SELECT count(*) FROM page_snapshots WHERE page_id IN (${list})`),
    count('editing', `SELECT count(*) FROM page_snapshot_parts WHERE page_id IN (${list})`),
  ])
  return { log, replicas, snapshots, parts, total: log + replicas + snapshots + parts }
}

const pageRowsForWorkspace = (workspace) => count('editing', `SELECT count(*) FROM pages WHERE workspace_id = '${uuid(workspace)}'`)
const pageRowsById = (pages) => count('editing', `SELECT count(*) FROM pages WHERE id IN (${uuidList(pages)})`)
const accessRows = (workspace) => count('editing', `SELECT count(*) FROM accesses WHERE workspace_id = '${uuid(workspace)}'`)
const threadRowsForPages = (pages) => count('discussion', `SELECT count(*) FROM comment_threads WHERE page_id IN (${uuidList(pages)})`)
const threadRowsForWorkspace = (workspace) => count('discussion', `SELECT count(*) FROM comment_threads WHERE workspace_id = '${uuid(workspace)}'`)
const commentRowsForThreads = (threads) => count('discussion', `SELECT count(*) FROM comments WHERE thread_id IN (${uuidList(threads)})`)
const memberRows = (workspace) => count('membership', `SELECT count(*) FROM members WHERE workspace_id = '${uuid(workspace)}'`)
const invitationRows = (workspace) => count('membership', `SELECT count(*) FROM invitations WHERE workspace_id = '${uuid(workspace)}'`)
// Distinct sentinel for SQL NULL so a missing user row (empty output) never matches a cleared main workspace
const mainWorkspaceOf = (who) => query('account', `SELECT coalesce(main_workspace_id::text, '${NO_MAIN}') FROM users WHERE user_id = '${uuid(who.id)}'`)

/** Builds a workspace with two members whose main workspace it is, a pending invitation, three levels of pages with snapshots, and threads on every page. */
async function buildWorkspaceForDeletion(name) {
  const [admin, member, invitee] = await Promise.all([user(`${name}-admin`), user(`${name}-member`), user(`${name}-invitee`)])
  const workspace = await createWorkspace(admin, name)
  const root = await eventually('root page in page tree', () => rootPage(admin, workspace))
  await joinWorkspace(admin, workspace, member, 'Editor')
  const pending = await call(admin, 'POST', `/v1/workspaces/${workspace}/invitations`, { email: invitee.email, role: 'Viewer' })
  assert.equal(pending.status, 201, pending.body)

  await openWorkspace(admin, workspace)
  await openWorkspace(member, workspace)
  assert.equal(await mainWorkspaceOf(admin), workspace)
  assert.equal(await mainWorkspaceOf(member), workspace)

  // Three levels under the workspace: root -> childA -> grandChild, plus sibling childB
  const rootData = await populatePage(admin, root, ['a1', 'a2'])
  const [childA, childB] = rootData.children.map((c) => c.pageId)
  const childAData = await populatePage(member, childA, ['a1'])
  const [grandChild] = childAData.children.map((c) => c.pageId)
  const childBData = await populatePage(admin, childB)
  const grandChildData = await populatePage(member, grandChild)

  const pages = [root, childA, childB, grandChild]
  const threads = [...rootData.threads, ...childAData.threads, ...childBData.threads, ...grandChildData.threads]

  // Verify the whole tree through GET /v1/workspaces/{workspaceId}/pages before deletion
  const tree = await pageTree(admin, workspace)
  assert.ok(tree, 'page tree is readable before deletion')
  const parents = new Map(tree.map((p) => [p.pageId, p.parentId]))
  assert.equal(parents.size, 4)
  assert.equal(parents.get(root), undefined)
  assert.equal(parents.get(childA), root)
  assert.equal(parents.get(childB), root)
  assert.equal(parents.get(grandChild), childA)

  // Ensure both members are in Editing's copy of the roles and snapshots/threads are seeded
  await eventually('accesses populated for workspace', async () => (await accessRows(workspace)) >= 2)
  assert.equal(await threadRowsForWorkspace(workspace), threads.length)
  assert.equal(await memberRows(workspace), 2)
  assert.equal(await invitationRows(workspace), 1)
  const beforeContent = await contentRows(pages)
  assert.ok(beforeContent.log >= 4 && beforeContent.replicas >= 4 && beforeContent.snapshots === 4 && beforeContent.parts >= 4)

  return { admin, member, workspace, root, childA, childB, grandChild, pages, threads }
}

/** Asserts that every service cleaned up everything of a deleted workspace. */
async function assertWorkspaceDeleted({ admin, member, workspace, pages, threads }, within = 30_000) {
  await eventually('membership and invitations deleted', async () => (await memberRows(workspace)) === 0 && (await invitationRows(workspace)) === 0, within)
  await eventually('main workspace cleared for every member', async () => (await mainWorkspaceOf(admin)) === NO_MAIN && (await mainWorkspaceOf(member)) === NO_MAIN, within)
  await eventually('all pages and sub-pages deleted from Editing', async () => (await pageRowsForWorkspace(workspace)) === 0 && (await pageRowsById(pages)) === 0, within)
  await eventually('all page content dropped in Editing', async () => (await contentRows(pages)).total === 0, within)
  await eventually('accesses cleared in Editing', async () => (await accessRows(workspace)) === 0, within)
  await eventually('all threads and comments deleted in Discussion', async () => (await threadRowsForWorkspace(workspace)) === 0 && (await threadRowsForPages(pages)) === 0 && (await commentRowsForThreads(threads)) === 0, within)

  // The page tree and membership endpoints answer 404 once the user is no longer a member
  assert.equal((await call(admin, 'GET', `/v1/workspaces/${workspace}/pages`)).status, 404)
  assert.equal((await call(member, 'GET', `/v1/workspaces/${workspace}/pages`)).status, 404)
  assert.equal((await call(admin, 'GET', `/v1/workspaces/${workspace}/members`)).status, 404)
  for (const who of [admin, member]) {
    const dir = await call(who, 'GET', '/v1/directory')
    assert.equal(dir.status, 200)
    const entries = JSON.parse(dir.body).workspaces
    assert.ok(!entries.some((entry) => entry.workspaceId === workspace), `${who.name} directory no longer lists deleted workspace`)
    assert.ok(!entries.some((entry) => entry.main), `${who.name} has no main workspace after losing it`)
  }
}

test('Workspace Created creates the membership for the creator and the root page in the page tree', async () => {
  const admin = await user('wc-admin')
  const workspace = await createWorkspace(admin, 'Created cascade')

  const members = await eventually('creator becomes Admin in Membership', async () => {
    const res = await call(admin, 'GET', `/v1/workspaces/${workspace}/members`)
    return res.status === 200 ? JSON.parse(res.body).members : undefined
  })
  assert.deepEqual(members, [{ userId: admin.id, role: 'Admin' }])

  const dir = await call(admin, 'GET', '/v1/directory')
  assert.equal(dir.status, 200)
  assert.ok(JSON.parse(dir.body).workspaces.some((w) => w.workspaceId === workspace && w.name === 'Created cascade' && w.role === 'Admin' && w.main === false))

  const tree = await eventually('root page appears in page tree', async () => {
    const pages = await pageTree(admin, workspace)
    return pages?.length === 1 ? pages : undefined
  })
  assert.equal(tree[0].parentId, undefined)
  assert.equal(tree[0].title, '')
})

test('Workspace Created finishes after Editing is stopped and restarted mid-cascade', async () => {
  const admin = await user('wc-edit-stop')
  let workspace
  await stop('editing')
  try {
    workspace = await createWorkspace(admin, 'Editing stopped')
    // Membership finishes its half while Editing is stopped
    await eventually('membership created while Editing is stopped', async () => {
      const res = await call(admin, 'GET', `/v1/workspaces/${workspace}/members`)
      return res.status === 200 && JSON.parse(res.body).members.some((m) => m.userId === admin.id && m.role === 'Admin')
    })
    assert.equal(await pageRowsForWorkspace(workspace), 0, 'Editing has not created the root page while stopped')
  } finally {
    await start('editing')
  }

  const root = await eventually('root page created after Editing restarts', () => rootPage(admin, workspace), RECOVERY)
  assert.ok(root)
})

test('Workspace Created finishes after Membership is stopped and restarted mid-cascade', async () => {
  const admin = await user('wc-mem-stop')
  let workspace
  await stop('membership')
  try {
    workspace = await createWorkspace(admin, 'Membership stopped')
    // Editing finishes its half while Membership is stopped
    await eventually('root page created while Membership is stopped', async () => (await pageRowsForWorkspace(workspace)) === 1)
    assert.equal(await memberRows(workspace), 0, 'Membership has not created the membership while stopped')
  } finally {
    await start('membership')
  }

  const members = await eventually('membership created after Membership restarts', async () => {
    const res = await call(admin, 'GET', `/v1/workspaces/${workspace}/members`)
    return res.status === 200 ? JSON.parse(res.body).members : undefined
  }, RECOVERY)
  assert.deepEqual(members, [{ userId: admin.id, role: 'Admin' }])
  const dir = await call(admin, 'GET', '/v1/directory')
  assert.equal(dir.status, 200)
  assert.ok(JSON.parse(dir.body).workspaces.some((w) => w.workspaceId === workspace && w.role === 'Admin'))
  assert.ok(await eventually('root page readable via page tree after Membership restarts', () => rootPage(admin, workspace), RECOVERY))
})

test('Page Deleted closes sessions with Session Closed, deletes nested sub-pages level by level, drops content and deletes threads', async () => {
  const admin = await user('pd-admin')
  const workspace = await createWorkspace(admin, 'Page deleted cascade')
  const root = await eventually('root page', () => rootPage(admin, workspace))

  // Build root -> sibling (kept) and root -> child -> {grandChild -> leaf, grandChild2} (deleted)
  const rootSession = session(admin, root)
  await rootSession.joined()
  assert.equal(rootSession.closed, undefined)
  await insertText(rootSession, 'a0')
  const branch = await insertPageBlock(rootSession, 'a1')
  const kept = await insertPageBlock(rootSession, 'a2')
  const rootThread = await openThread(admin, root, 'Root thread stays')

  const siblingData = await populatePage(admin, kept.pageId)
  const siblingSession = session(admin, kept.pageId)
  await siblingSession.joined()

  const childData = await populatePage(admin, branch.pageId, ['a1', 'a2'])
  const [grandChild, grandChild2] = childData.children.map((c) => c.pageId)
  const grandChildData = await populatePage(admin, grandChild, ['a1'])
  const [leaf] = grandChildData.children.map((c) => c.pageId)
  const grandChild2Data = await populatePage(admin, grandChild2)
  const leafData = await populatePage(admin, leaf)

  const deletedPages = [branch.pageId, grandChild, grandChild2, leaf]
  const deletedThreads = [...childData.threads, ...grandChildData.threads, ...grandChild2Data.threads, ...leafData.threads]

  // Verify full hierarchy through the page tree
  const beforeTree = await pageTree(admin, workspace)
  assert.equal(beforeTree.length, 6)
  const beforeParents = new Map(beforeTree.map((p) => [p.pageId, p.parentId]))
  assert.equal(beforeParents.get(branch.pageId), root)
  assert.equal(beforeParents.get(kept.pageId), root)
  assert.equal(beforeParents.get(grandChild), branch.pageId)
  assert.equal(beforeParents.get(grandChild2), branch.pageId)
  assert.equal(beforeParents.get(leaf), grandChild)

  // Verify snapshots, content rows and threads exist before deletion so post-checks cannot pass vacuously
  const beforeContent = await contentRows(deletedPages)
  assert.ok(beforeContent.log >= deletedPages.length && beforeContent.replicas >= deletedPages.length && beforeContent.snapshots === deletedPages.length && beforeContent.parts >= deletedPages.length)
  assert.equal(await threadRowsForPages(deletedPages), deletedThreads.length)

  // Open live sessions at all three deleted levels so Session Closed is checked at every level
  const childSession = session(admin, branch.pageId)
  const grandChildSession = session(admin, grandChild)
  const leafSession = session(admin, leaf)
  await Promise.all([childSession.joined(), grandChildSession.joined(), leafSession.joined()])
  assert.equal(childSession.closed, undefined)
  assert.equal(grandChildSession.closed, undefined)
  assert.equal(leafSession.closed, undefined)

  // Deleting the page block in root starts the Page Deleted cascade across editing-pages and Discussion
  await deleteBlock(rootSession, branch.blockId)

  for (const [label, s] of [['child', childSession], ['grandChild', grandChildSession], ['leaf', leafSession]]) {
    const closed = await s.ended()
    assert.ok(s.messages.some((m) => m.type === 'sessionClosed'), `${label} received Session Closed`)
    assert.equal(closed.code, 1000, `${label} closed cleanly after Session Closed`)
  }

  await eventually('deleted branch disappears from page tree', async () => {
    const ids = (await pageTree(admin, workspace))?.map((p) => p.pageId)
    return ids && ids.length === 2 && ids.includes(root) && ids.includes(kept.pageId)
  })
  await eventually('deleted pages and their content dropped in Editing', async () => (await pageRowsById(deletedPages)) === 0 && (await contentRows(deletedPages)).total === 0)
  await eventually('threads on deleted pages removed in Discussion', async () => (await threadRowsForPages(deletedPages)) === 0 && (await commentRowsForThreads(deletedThreads)) === 0)

  // API checks on deleted pages and threads: sessions cannot reopen and threads are gone
  for (const p of deletedPages) {
    assert.deepEqual(await threadsOf(admin, p), [])
    const reopen = session(admin, p)
    assert.equal((await reopen.ended()).code, FORBIDDEN, `reopening deleted page ${p} is refused`)
  }
  assert.equal((await call(admin, 'POST', `/v1/threads/${deletedThreads[0]}/comments`, { text: 'Too late' })).status, 404)

  // Unrelated pages, sessions and threads remain intact
  assert.equal(rootSession.closed, undefined)
  assert.equal(siblingSession.closed, undefined)
  assert.ok((await threadsOf(admin, root)).some((t) => t.threadId === rootThread))
  assert.equal((await threadsOf(admin, kept.pageId)).length, siblingData.threads.length)
  rootSession.close()
  siblingSession.close()
})

test('Page Deleted finishes after Discussion is stopped and restarted mid-cascade', async () => {
  const admin = await user('pd-disc-stop')
  const workspace = await createWorkspace(admin, 'Discussion stopped')
  const root = await eventually('root page', () => rootPage(admin, workspace))

  const rootSession = session(admin, root)
  await rootSession.joined()
  await insertText(rootSession, 'a0')
  const branch = await insertPageBlock(rootSession, 'a1')
  const rootThread = await openThread(admin, root, 'Root thread survives')

  const childData = await populatePage(admin, branch.pageId, ['a1'])
  const [grandChild] = childData.children.map((c) => c.pageId)
  const grandChildData = await populatePage(admin, grandChild)
  const deletedPages = [branch.pageId, grandChild]
  const deletedThreads = [...childData.threads, ...grandChildData.threads]

  const childSession = session(admin, branch.pageId)
  const grandChildSession = session(admin, grandChild)
  await Promise.all([childSession.joined(), grandChildSession.joined()])

  await stop('discussion')
  try {
    await deleteBlock(rootSession, branch.blockId)

    // Editing finishes its entire side while Discussion is stopped
    for (const [label, s] of [['child', childSession], ['grandChild', grandChildSession]]) {
      const closed = await s.ended()
      assert.ok(s.messages.some((m) => m.type === 'sessionClosed'), `${label} received Session Closed`)
      assert.equal(closed.code, 1000)
    }
    await eventually('sub-pages removed from page tree while Discussion is stopped', async () => {
      const pages = await pageTree(admin, workspace)
      return pages?.length === 1 && pages[0].pageId === root
    })
    await eventually('page content dropped while Discussion is stopped', async () => (await pageRowsById(deletedPages)) === 0 && (await contentRows(deletedPages)).total === 0)
    assert.equal(await threadRowsForPages(deletedPages), deletedThreads.length, 'Discussion still holds the threads while stopped')
  } finally {
    await start('discussion')
  }

  await eventually('threads deleted after Discussion restarts', async () => (await threadRowsForPages(deletedPages)) === 0 && (await commentRowsForThreads(deletedThreads)) === 0, RECOVERY)
  for (const p of deletedPages) assert.deepEqual(await threadsOf(admin, p), [])
  assert.ok((await threadsOf(admin, root)).some((t) => t.threadId === rootThread))
  rootSession.close()
})

test('Workspace Deleted deletes membership, root page, sub-pages, content and threads, and clears the main workspace of every member', async () => {
  const fixture = await buildWorkspaceForDeletion('wd-clean')
  const openSession = session(fixture.admin, fixture.root)
  await openSession.joined()

  const deleted = await call(fixture.admin, 'DELETE', `/v1/workspaces/${fixture.workspace}`)
  assert.equal(deleted.status, 204, deleted.body)

  // Both WorkspaceMembershipDeleted (4403) and PageDeleted (Session Closed + 1000) race to close the session
  const closed = await openSession.ended()
  assert.ok(closed.code === FORBIDDEN || (closed.code === 1000 && openSession.messages.some((m) => m.type === 'sessionClosed')), `unexpected close: ${JSON.stringify(closed)}`)

  await assertWorkspaceDeleted(fixture)
})

test('Workspace Deleted finishes after Editing is stopped and restarted mid-cascade, leaving no sub-page behind', async () => {
  const fixture = await buildWorkspaceForDeletion('wd-edit-stop')

  await stop('editing')
  try {
    const deleted = await call(fixture.admin, 'DELETE', `/v1/workspaces/${fixture.workspace}`)
    assert.equal(deleted.status, 204, deleted.body)

    // Membership and Account finish their side while Editing is stopped
    await eventually('membership deleted while Editing is stopped', async () => (await memberRows(fixture.workspace)) === 0 && (await invitationRows(fixture.workspace)) === 0)
    await eventually('main workspace cleared while Editing is stopped', async () => (await mainWorkspaceOf(fixture.admin)) === NO_MAIN && (await mainWorkspaceOf(fixture.member)) === NO_MAIN)

    // Editing and Discussion have not run yet because Editing has not read Workspace Deleted
    assert.equal(await pageRowsForWorkspace(fixture.workspace), fixture.pages.length, 'Editing still holds root and sub-pages while stopped')
    assert.equal(await threadRowsForWorkspace(fixture.workspace), fixture.threads.length, 'Discussion still holds threads before Editing publishes Page Deleted')
  } finally {
    await start('editing')
  }

  await assertWorkspaceDeleted(fixture, RECOVERY)
})

test('Workspace Deleted finishes when Editing is stopped mid-cascade in editing-pages, leaving no sub-page behind', async () => {
  const fixture = await buildWorkspaceForDeletion('wd-pages-stop')
  const lock = await holdPageLock(fixture.childA)
  let editingStopped = false
  try {
    const deleted = await call(fixture.admin, 'DELETE', `/v1/workspaces/${fixture.workspace}`)
    assert.equal(deleted.status, 204, deleted.body)

    // Wait until editing-account deleted root and published Page Deleted, and editing-pages is blocked on our exact childA lock
    await eventually('editing-pages blocks on descendant deletion', async () => {
      const rootGone = (await pageRowsById([fixture.root])) === 0
      const blocked = await count(
        'editing',
        `SELECT count(*) FROM pg_stat_activity WHERE datname = 'editing' AND wait_event_type = 'Lock' AND ${lock.pid} = ANY(pg_blocking_pids(pid)) AND query LIKE 'DELETE FROM pages%'`,
      )
      return rootGone && blocked >= 1
    })

    // Mid-cascade state: root is gone from pages, its content is still there, and descendants and their threads remain
    assert.equal(await pageRowsById([fixture.childA, fixture.grandChild]), 2, 'descendants remain while editing-pages is blocked')
    assert.ok((await contentRows([fixture.root])).total > 0, 'root content has not been dropped before sub-pages finish')
    assert.equal(await threadRowsForPages([fixture.grandChild]), 2, 'grandChild threads remain before grandChild Page Deleted')

    // Stop Editing while editing-pages holds the uncommitted cascade; -t 2 sends SIGKILL while blocked on the lock
    editingStopped = true
    await stop('editing', 2)
    await lock.release()

    // With Editing stopped and the lock released, the unfinished cascade work is still pending (PostgreSQL may commit
    // the already-queued autocommit DELETE of childA when its dead backend wakes, but grandChild and root's content stay)
    assert.equal(await pageRowsById([fixture.grandChild]), 1, 'grandChild remains while Editing is stopped')
    assert.ok((await contentRows([fixture.root])).total > 0, 'root content remains while Editing is stopped')
    assert.ok((await contentRows([fixture.grandChild])).total > 0, 'grandChild content remains while Editing is stopped')
    assert.equal(await threadRowsForPages([fixture.grandChild]), 2, 'grandChild threads remain while Editing is stopped')
  } finally {
    await lock.release()
    if (editingStopped) await start('editing')
  }

  // Allow headroom for Kafka's consumer group session timeout after the abrupt stop
  await assertWorkspaceDeleted(fixture, UNCLEAN_RECOVERY)
})

test('Member Removed clears the main workspace after Account is stopped and restarted mid-cascade', async () => {
  const [admin, member] = await Promise.all([user('mr-acc-admin'), user('mr-acc-member')])
  const workspace = await createWorkspace(admin, 'Account stopped')
  await eventually('root page', () => rootPage(admin, workspace))
  await joinWorkspace(admin, workspace, member, 'Editor')
  await openWorkspace(member, workspace)
  assert.equal(await mainWorkspaceOf(member), workspace)
  await eventually('Editing copy has member', async () => (await query('editing', `SELECT access FROM accesses WHERE workspace_id = '${uuid(workspace)}' AND user_id = '${uuid(member.id)}'`)) === 'change')

  await stop('account')
  try {
    const removed = await call(admin, 'DELETE', `/v1/workspaces/${workspace}/members/${member.id}`)
    assert.equal(removed.status, 204, removed.body)

    // Editing drops the member's access while Account is stopped
    await eventually('Editing revoked access while Account is stopped', async () => (await query('editing', `SELECT access FROM accesses WHERE workspace_id = '${uuid(workspace)}' AND user_id = '${uuid(member.id)}'`)) === '')
    assert.equal(await mainWorkspaceOf(member), workspace, 'Account still holds the main workspace while stopped')
  } finally {
    await start('account')
  }

  await eventually('main workspace cleared after Account restarts', async () => (await mainWorkspaceOf(member)) === NO_MAIN, RECOVERY)
})
