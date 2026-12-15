// Helpers of the browser tests: users and workspaces made through the gateway, and clients in Chromium, each in a
// browser context of its own, whose WebSocket to Editing the test can hold, cut and drop messages of.
import { test as base, expect } from '@playwright/test'
import { URL, call, compose, eventually, joinWorkspace, rootPage, user } from '../system.mjs'

export { expect, user }

/** The test of Playwright, with `open` (see below) on its browser, whose contexts close at the end of the test. */
export const test = base.extend({
  open: async ({ browser }, use) => {
    const opened = []
    await use(async (...args) => {
      const client = await open(browser, ...args)
      opened.push(client)
      return client
    })
    for (const { context } of opened) await context.close()
  },
})

/** A new workspace of `owner`, with `members` as [user, role] pairs, once each of them reads its root page. */
export async function workspace(owner, members = []) {
  const created = await call(owner, 'POST', '/v1/workspaces', { name: 'Research' })
  expect(created.status, created.body).toBe(201)
  const { workspaceId } = JSON.parse(created.body)
  const root = await eventually('the root page', () => rootPage(owner, workspaceId))
  for (const [member, role] of members) {
    await joinWorkspace(owner, workspaceId, member, role)
    await eventually(`${member.name} reads the root page`, () => rootPage(member, workspaceId))
  }
  return { workspaceId, root, path: `/workspaces/${workspaceId}/pages/${root}` }
}

/** Alice, an Editor of a new workspace, and Bob, with `role` in it, each with its root page open through `open`: their clients. */
export async function pair(open, role = 'Editor') {
  const [admin, alice, bob] = [await user('admin'), await user('alice'), await user('bob')]
  const { path } = await workspace(admin, [
    [alice, 'Editor'],
    [bob, role],
  ])
  return [await open(alice, path), await open(bob, path, { editable: role !== 'Viewer' })]
}

// The keys of the start and the end of a line, which macOS has on Meta and the arrows
export const [LINE_START, LINE_END] = process.platform === 'darwin' ? ['Meta+ArrowLeft', 'Meta+ArrowRight'] : ['Home', 'End']

const SESSION = /\/v1\/pages\/([^/]+)\/session$/

/**
 * Signs `who` in, in a new context of `browser`, opens `path` and waits for the editor of the page. Its link to Editing
 * can be held (`hold`, then `release`: what Editing sends waits, so the edits made meanwhile are concurrent with those
 * of the others), lose what the client sends (`drop`, until `restore`) and be cut (`cut`, then `restore`: the
 * connection closes as a network failure would, and every new one fails until it is restored). The client keeps the
 * messages that reached Editing (`sent`) and the page (`received`), and the kind of each measure it sent (`measured`).
 */
export async function open(browser, who, path, { editable = true } = {}) {
  const context = await browser.newContext({ baseURL: URL })
  const link = { held: false, dropped: false, cut: false, waiting: [], sockets: [] }
  const [sent, received, measured] = [[], [], []]
  // The page of each message, since an operation is unique only in its page
  const page = (ws) => ws.url().match(SESSION)[1]
  const deliver = (ws, message) => {
    received.push({ page: page(ws), ...JSON.parse(message) })
    ws.send(message)
  }
  // Closing either side closes the other, since no handler of the close is set
  await context.routeWebSocket(SESSION, (ws) => {
    if (link.cut) {
      return ws.close({ code: 1001 })
    }
    const server = ws.connectToServer()
    link.sockets.push({ ws, server })
    ws.onMessage((message) => {
      if (!link.dropped) {
        sent.push({ page: page(ws), ...JSON.parse(message) })
        server.send(message)
      }
    })
    server.onMessage((message) => (link.held ? link.waiting.push([ws, message]) : deliver(ws, message)))
  })
  await context.route('**/v1/pages/*/measures', (route) => {
    for (const { measure } of route.request().postDataJSON().measures) measured.push(measure)
    return route.continue()
  })
  const tab = await context.newPage()
  await tab.goto('/sign-in')
  await tab.getByLabel('Email').fill(who.email)
  await tab.getByLabel('Password').fill(who.password)
  await tab.getByRole('button', { name: 'Sign in' }).click()
  await tab.waitForURL((url) => url.pathname !== '/sign-in')
  await tab.goto(path)
  await expect(editor(tab)).toHaveAttribute('contenteditable', String(editable))
  return {
    who,
    page: tab,
    context,
    sent,
    received,
    measured,
    hold: () => (link.held = true),
    release: () => {
      link.held = false
      for (const [ws, message] of link.waiting.splice(0)) deliver(ws, message)
    },
    drop: () => (link.dropped = true),
    cut: () => {
      link.cut = true
      link.waiting.length = 0
      for (const { ws, server } of link.sockets.splice(0)) {
        ws.close({ code: 1001 })
        server.close()
      }
    },
    restore: () => {
      link.cut = false
      link.dropped = false
    },
  }
}

/** The avatars of the users who have the page open. */
export const collaborators = (page) => page.getByRole('list', { name: 'Connected collaborators' })

/** The avatar of `who` among the collaborators the page shows. */
export const avatar = (page, who) => collaborators(page).getByRole('listitem').filter({ hasText: name(who) }).locator('.avatar')

/** The name the client shows for `who`, a member of the same workspace with no first or last name: their email address. */
export const name = (who) => who.email

/** The content of the page, which takes the input of the user. */
export const editor = (page) => page.locator('.bn-editor')

/** The text of each block of the page, in the order the page shows them, a nested block after its parent and indented by two spaces for each block it is nested in. */
export const texts = (page) =>
  editor(page).evaluate((root) =>
    [...root.querySelectorAll('.bn-block-content')].map((block) => {
      // The blocks at the top of the page are in a group of their own too
      let depth = -1
      for (let parent = block.parentElement; parent !== root; parent = parent.parentElement) {
        if (parent.classList.contains('bn-block-group')) depth++
      }
      return '  '.repeat(depth) + block.textContent
    }),
  )

/** The type of each block of the page, in the same order. */
export const types = (page) => editor(page).evaluate((root) => [...root.querySelectorAll('.bn-block-content')].map((block) => block.dataset.contentType))

/** Waits until every client shows the blocks with `expected` texts and Editing has acknowledged all it sent, then checks that all clients show them still. */
export async function converge(clients, expected) {
  const shown = () => Promise.all(clients.map(({ page }) => texts(page)))
  await expect.poll(shown).toEqual(clients.map(() => expected))
  for (const client of clients) await acknowledged(client)
  await expect.poll(shown).toEqual(clients.map(() => expected))
}

const key = (page, { replica, counter }) => `${page}/${replica}:${counter}`
const submissions = ({ sent }) => sent.filter(({ type }) => type === 'submitEdit')

/** Orders the identities of two operations as the CRDT does: by counter, then by replica. */
export const compareIds = (a, b) => a.counter - b.counter || a.replica - b.replica

/** Waits until Editing has acknowledged each operation the client sent, or relayed it back after a rejoin, and checks that it refused none. */
export async function acknowledged(client) {
  const unacknowledged = () => {
    const acknowledged = new Set(
      client.received.flatMap(({ page, type, id, operation }) => (type === 'ack' ? [key(page, id)] : type === 'relayed' ? [key(page, operation.id)] : [])),
    )
    return submissions(client)
      .map(({ page, operation }) => key(page, operation.id))
      .filter((sent) => !acknowledged.has(sent))
  }
  await expect.poll(unacknowledged).toEqual([])
  expect(client.received.filter(({ type }) => type === 'refused')).toEqual([])
}

/** The operations the client submitted that reached Editing. */
export const submitted = (client) => submissions(client).map(({ operation }) => operation)

/** The operations of the others that Editing relayed to the client. */
export const relayed = (client) => {
  const own = new Set(submissions(client).map(({ page, operation }) => key(page, operation.id)))
  return client.received.filter(({ page, type, operation }) => type === 'relayed' && !own.has(key(page, operation.id))).map(({ operation }) => operation)
}

/** Waits until the client has submitted an operation with the fields of each of `operations`. */
export async function submits(client, ...operations) {
  await expect.poll(() => submitted(client)).toEqual(expect.arrayContaining(operations.map((operation) => expect.objectContaining(operation))))
}

/** Waits until every client shows the same blocks, and returns their texts and types as all clients showed them. */
export async function same(clients) {
  let shown
  await expect
    .poll(async () => {
      shown = await Promise.all(clients.map(async ({ page }) => ({ texts: await texts(page), types: await types(page) })))
      return new Set(shown.map((blocks) => JSON.stringify(blocks))).size
    })
    .toBe(1)
  return shown[0]
}

/** Puts the cursor of `client` in the block with text `text`, after `offset` characters, as the user does with the keys. */
export async function cursor({ page }, text, offset = text.length) {
  await page.locator('.bn-inline-content').filter({ hasText: new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }).click()
  // Right after a click that focuses it, the editor can put the cursor back where the click left it, over the keys
  // pressed meanwhile: move it again until it stays where the keys took it
  await expect(async () => {
    await page.keyboard.press(LINE_START)
    for (let i = 0; i < offset; i++) await page.keyboard.press('ArrowRight')
    expect(await caret(page)).toBe(offset)
  }).toPass({ timeout: 15_000 })
}

/** How many characters of its block come before the cursor of `page`, -1 if the cursor is in no block. */
const caret = (page) =>
  page.evaluate(() => {
    const { anchorNode, anchorOffset } = getSelection()
    const block = (anchorNode instanceof Element ? anchorNode : anchorNode?.parentElement)?.closest('.bn-inline-content')
    if (!block) return -1
    const before = document.createRange()
    before.setStart(block, 0)
    before.setEnd(anchorNode, anchorOffset)
    return before.toString().length
  })

/** Types `lines` in the empty page of the first client, one block each, and waits until every client shows them. */
export async function write(clients, lines) {
  const [{ page }] = clients
  await editor(page).locator('.bn-inline-content').first().click()
  for (const [i, line] of lines.entries()) {
    if (i > 0) await page.keyboard.press('Enter')
    await page.keyboard.type(line)
  }
  await converge(clients, lines)
}

/** Holds the links of `clients`, runs `edits` at once, then releases the links, so Editing orders edits no client saw. */
export async function concurrently(clients, ...edits) {
  for (const client of clients) client.hold()
  await Promise.all(edits.map((edit) => edit()))
  for (const client of clients) client.release()
}

/** How many measures of each kind Editing took from the clients. */
export async function measures() {
  const metrics = await compose('exec', '-T', 'web', 'wget', '-qO-', 'http://editing:8080/metrics')
  const counts = {}
  for (const [, measure, count] of metrics.matchAll(/^editing_client_seconds_count\{measure="(\w+)"\} (\d+)$/gm)) counts[measure] = Number(count)
  return counts
}
