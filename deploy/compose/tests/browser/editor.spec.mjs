import { LINE_END, concurrently, converge, cursor, editor, expect, pair, relayed, submits, submitted, test, texts, user, workspace, write } from './clients.mjs'

/** Two Editors of a new workspace, with its root page open, which holds `lines`: their clients. */
async function editors(open, lines) {
  const clients = await pair(open)
  await write(clients, lines)
  return clients
}

test('the cursor, the selection and the focus stay where the user left them under remote edits', async ({ open }) => {
  const [a, b] = await editors(open, ['Hello world'])
  await cursor(b, 'Hello world', 6)
  await cursor(a, 'Hello world', 0)
  await a.page.keyboard.type('Oh, ')
  await converge([a, b], ['Oh, Hello world'])
  await expect(editor(b.page)).toBeFocused()
  await b.page.keyboard.type('big ')
  await converge([a, b], ['Oh, Hello big world'])

  await b.page.keyboard.press(`Shift+${LINE_END}`)
  await a.page.keyboard.type('well, ')
  await converge([a, b], ['Oh, well, Hello big world'])
  await expect(editor(b.page)).toBeFocused()
  expect(await b.page.evaluate(() => getSelection().toString())).toBe('world')
  await b.page.keyboard.type('there')
  await converge([a, b], ['Oh, well, Hello big there'])
})

test('undo takes back only the edits of the user', async ({ open }) => {
  const [a, b] = await editors(open, ['Hello', 'world'])
  await cursor(a, 'Hello')
  await a.page.keyboard.type(' there')
  await converge([b], ['Hello there', 'world'])
  await cursor(b, 'Hello there', 0)
  await b.page.keyboard.type('Oh, ')
  await cursor(b, 'world')
  await b.page.keyboard.type('!')
  await converge([a, b], ['Oh, Hello there', 'world!'])
  await a.page.keyboard.press('ControlOrMeta+z')
  await converge([a, b], ['Oh, Hello', 'world!'])
})

test('a paste of several blocks divides the block while another collaborator types after the cursor', async ({ open }) => {
  const [a, b] = await editors(open, ['Hello world'])
  await a.context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await a.page.evaluate(() =>
    navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob(['<p>one</p><p>two</p>'], { type: 'text/html' }),
        'text/plain': new Blob(['one\n\ntwo'], { type: 'text/plain' }),
      }),
    ]),
  )
  await concurrently(
    [a, b],
    async () => {
      await cursor(a, 'Hello world', 6)
      await a.page.keyboard.press('ControlOrMeta+v')
    },
    async () => {
      await cursor(b, 'Hello world')
      await b.page.keyboard.type('!')
    },
  )
  await converge([a, b], ['Hello one', 'twoworld!'])
})

test('a composition goes on while remote edits come into its block, which show once it ends', async ({ open }) => {
  const [a, b] = await editors(open, ['Hello world'])
  await a.page.evaluate(() => {
    window.compositions = []
    for (const type of ['compositionstart', 'compositionend']) document.addEventListener(type, () => window.compositions.push(type), true)
  })
  await cursor(a, 'Hello world')
  // Chromium composes as an input method does, through the DevTools protocol
  const ime = await a.context.newCDPSession(a.page)
  await ime.send('Input.imeSetComposition', { text: 'k', selectionStart: 1, selectionEnd: 1 })
  await ime.send('Input.imeSetComposition', { text: 'ka', selectionStart: 2, selectionEnd: 2 })
  await converge([a, b], ['Hello worldka'])

  const before = submitted(b).length
  const typed = () => submitted(b).slice(before)
  await cursor(b, 'Hello worldka', 0)
  await b.page.keyboard.type('Oh ')
  await converge([b], ['Oh Hello worldka'])
  // The edits of Bob reach the page of Alice, and wait there while the composition goes on
  await expect.poll(() => typed().map(({ text }) => text).join('')).toBe('Oh ')
  await expect.poll(() => relayed(a).map(({ id }) => id)).toEqual(expect.arrayContaining(typed().map(({ id }) => id)))
  await a.page.waitForTimeout(500)
  expect(await texts(a.page)).toEqual(['Hello worldka'])
  await ime.send('Input.imeSetComposition', { text: 'かn', selectionStart: 2, selectionEnd: 2 })
  await ime.send('Input.insertText', { text: 'かん' })

  await converge([a, b], ['Oh Hello worldかん'])
  expect(await a.page.evaluate(() => window.compositions)).toEqual(['compositionstart', 'compositionend'])
})

test('a sub-page opens from its page block and from the sidebar', async ({ open }) => {
  const alice = await user('alice')
  const { workspaceId, root: rootId } = await workspace(alice)
  const a = await open(alice, `/workspaces/${workspaceId}`)
  const root = a.page.url()
  const visited = []
  a.page.on('framenavigated', (frame) => frame === a.page.mainFrame() && visited.push(frame.url()))
  await editor(a.page).locator('.bn-inline-content').first().click()
  a.hold()
  await a.page.keyboard.type('/Page')
  await a.page.getByRole('option', { name: /^Page/ }).click()
  const block = editor(a.page).locator('a.page-block')
  // The page block opens nothing before Editing has acknowledged it
  await submits(a, { content: expect.objectContaining({ type: 'pageBlock' }) })
  await block.click()
  await a.page.waitForTimeout(500)
  // Neither the address nor a session ever went to the sub-page
  expect(visited.filter((url) => url !== root)).toEqual([])
  expect(a.sent.filter(({ page }) => page !== rootId)).toEqual([])
  a.release()
  const subPage = new RegExp(`/workspaces/${workspaceId}/pages/[0-9a-f-]{36}$`)
  await expect(async () => {
    await block.click()
    await expect(a.page).toHaveURL(subPage, { timeout: 1_000 })
  }).toPass()
  const url = a.page.url()
  await expect(editor(a.page)).toHaveAttribute('contenteditable', 'true')
  await editor(a.page).locator('.bn-inline-content').first().click()
  await a.page.keyboard.type('Inside')

  const pages = a.page.getByRole('navigation', { name: 'Workspace' }).locator('.page-tree')
  await pages.locator(`a[href="/workspaces/${workspaceId}"]`).click()
  await expect(block).toBeVisible()
  await pages.locator(`a[href="${new URL(url).pathname}"]`).click()
  await expect(a.page).toHaveURL(url)
  await expect(editor(a.page)).toHaveAttribute('contenteditable', 'true')
  await converge([a], ['Inside'])
})

test('a page block copied pastes as a link to its sub-page, one cut moves where it is pasted, and deleting one asks first', async ({ open }) => {
  const alice = await user('alice')
  const { path } = await workspace(alice)
  const a = await open(alice, path)
  await a.context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await write([a], ['first', 'second', 'third'])
  await cursor(a, 'first')
  await a.page.keyboard.press('Enter')
  await a.page.keyboard.type('/Page')
  await a.page.getByRole('option', { name: /^Page/ }).click()
  await converge([a], ['first', ' Untitled', 'second', 'third'])
  const [{ id: pageBlock }] = submitted(a).filter(({ content }) => content?.type === 'pageBlock')
  // The page block is selected from the start of the block after it, with no empty toolbar over it
  const select = async (after) => {
    await cursor(a, after, 0)
    await a.page.keyboard.press('ArrowUp')
  }
  await select('second')
  await expect(a.page.locator('.bn-formatting-toolbar')).toBeHidden()

  await a.page.keyboard.press('ControlOrMeta+c')
  await cursor(a, 'third')
  await a.page.keyboard.press('ControlOrMeta+v')
  await converge([a], ['first', ' Untitled', 'second', 'third', 'Untitled'])
  const subPage = await editor(a.page).locator('a.page-block').evaluate((link) => link.href)
  await expect(editor(a.page).locator('.bn-inline-content a')).toHaveAttribute('href', subPage)
  // The cursor is in the link, whose toolbar closes with Escape
  await a.page.keyboard.press('Escape')

  await select('second')
  await a.page.keyboard.press('ControlOrMeta+x')
  await cursor(a, 'third')
  await a.page.keyboard.press('ControlOrMeta+v')
  await converge([a], ['first', 'second', 'third', ' Untitled', 'Untitled'])
  await submits(a, { type: 'moveBlock', block: pageBlock })

  const asked = []
  a.page.on('dialog', (dialog) => {
    asked.push(dialog.message())
    return asked.length === 1 ? dialog.dismiss() : dialog.accept()
  })
  await select('Untitled')
  await a.page.keyboard.press('Backspace')
  await expect.poll(() => asked).toEqual(['Delete Untitled with all its pages and discussions?'])
  await converge([a], ['first', 'second', 'third', ' Untitled', 'Untitled'])
  await a.page.keyboard.press('Backspace')
  await submits(a, { type: 'deleteBlock', block: pageBlock })
  await converge([a], ['first', 'second', 'third', 'Untitled'])
  expect(a.received.filter(({ type }) => type === 'refused')).toEqual([])
})
