import { acknowledged, avatar, compareIds, concurrently, converge, cursor, editor, expect, measures, name, pair, same, submits, submitted, test, texts, types, write } from './clients.mjs'

const divide = (client, text, offset) => async () => {
  await cursor(client, text, offset)
  await client.page.keyboard.press('Enter')
}
const join = (client, text) => async () => {
  await cursor(client, text, 0)
  await client.page.keyboard.press('Backspace')
}
const append = (client, text, typed) => async () => {
  await cursor(client, text)
  await client.page.keyboard.type(typed)
}

test('collaborators see each other, merge their edits and send the measures of the browser', async ({ open }) => {
  const before = await measures()
  const [a, b] = await pair(open)
  await expect(avatar(a.page, b.who)).toHaveText(name(b.who)[0].toUpperCase())
  await expect(avatar(b.page, a.who)).toHaveText(name(a.who)[0].toUpperCase())

  await write([a, b], ['Hello'])
  await concurrently(
    [a, b],
    async () => {
      await cursor(a, 'Hello', 0)
      await a.page.keyboard.type('Oh, ')
    },
    async () => {
      await cursor(b, 'Hello')
      await b.page.keyboard.type(' world')
    },
  )
  await converge([a, b], ['Oh, Hello world'])

  await b.page.getByRole('link', { name: 'Settings and members' }).click()
  await expect(avatar(a.page, b.who)).toHaveCount(0)
  // The clients send their measures every 10 s, and when they leave the page; each one they sent, and none other, is in
  // the histograms of Editing, since no other test runs meanwhile
  const kinds = ['render', 'ack', 'remoteRender', 'interactive']
  for (const client of [a, b]) await expect.poll(() => kinds.filter((kind) => client.measured.includes(kind))).toEqual(kinds)
  const missing = async () => {
    const after = await measures()
    const sent = (kind) => [a, b].flatMap(({ measured }) => measured).filter((measure) => measure === kind).length
    return Object.fromEntries(kinds.map((kind) => [kind, sent(kind) - ((after[kind] ?? 0) - (before[kind] ?? 0))]))
  }
  await expect.poll(missing).toEqual(Object.fromEntries(kinds.map((kind) => [kind, 0])))
})

test('concurrent changes to the same blocks keep the same effect for both collaborators', async ({ open }) => {
  const [a, b] = await pair(open)
  await write([a, b], ['one', 'two', 'three', 'four', 'five', 'six'])
  await concurrently(
    [a, b],
    async () => {
      await a.page.locator('.bn-block-content').filter({ hasText: /^one$/ }).hover()
      await a.page.getByRole('button', { name: 'Open block menu' }).click()
      await a.page.getByRole('menuitem', { name: 'Delete' }).click()
      await cursor(a, 'two', 0)
      await a.page.keyboard.press('ControlOrMeta+Alt+1')
      await cursor(a, 'four', 0)
      await a.page.keyboard.press('Backspace')
      await cursor(a, 'six')
      await a.page.keyboard.press('ControlOrMeta+Shift+ArrowUp')
      // Until the edits of Bob come, Alice sees only hers, and they reached Editing
      await expect.poll(() => texts(a.page)).toEqual(['two', 'threefour', 'six', 'five'])
      expect(await types(a.page)).toEqual(['heading', 'paragraph', 'paragraph', 'paragraph'])
      await submits(a, { type: 'deleteBlock' }, { type: 'updateBlock', content: expect.objectContaining({ type: 'heading' }) }, { type: 'joinBlock' }, { type: 'moveBlock' })
    },
    async () => {
      await cursor(b, 'one')
      await b.page.keyboard.type('!')
      await cursor(b, 'two', 0)
      await b.page.keyboard.press('ControlOrMeta+Shift+8')
      await cursor(b, 'four', 0)
      await b.page.keyboard.press('ControlOrMeta+Alt+2')
      await cursor(b, 'six')
      for (let i = 0; i < 5; i++) await b.page.keyboard.press('ControlOrMeta+Shift+ArrowUp')
      await expect.poll(() => texts(b.page)).toEqual(['six', 'one!', 'two', 'three', 'four', 'five'])
      expect(await types(b.page)).toEqual(['paragraph', 'paragraph', 'bulletListItem', 'paragraph', 'heading', 'paragraph'])
      await submits(
        b,
        { type: 'insertText', text: '!' },
        { type: 'updateBlock', content: expect.objectContaining({ type: 'bulletedList' }) },
        { type: 'updateBlock', content: expect.objectContaining({ type: 'heading' }) },
        { type: 'moveBlock' },
      )
    },
  )
  // Editing acknowledges every edit; the edit of a deleted block is lost, one of the two types and one of the two moves
  // win, and the type of a joined block changes nothing
  for (const client of [a, b]) await acknowledged(client)
  const blocks = await same([a, b])
  expect([
    ['two', 'threefour', 'six', 'five'],
    ['six', 'two', 'threefour', 'five'],
  ]).toContainEqual(blocks.texts)
  // Of the two types, the one whose operation has the greater identity
  const [heading] = submitted(a).filter(({ type, content }) => type === 'updateBlock' && content.type === 'heading')
  const [bullet] = submitted(b).filter(({ type, content }) => type === 'updateBlock' && content.type === 'bulletedList')
  expect(blocks.types[blocks.texts.indexOf('two')]).toBe(compareIds(heading.id, bullet.id) > 0 ? 'heading' : 'bulletListItem')
  expect(blocks.types[blocks.texts.indexOf('threefour')]).toBe('paragraph')
})

test('a move of a block that another collaborator joined moves only the blocks nested in it', async ({ open }) => {
  const [a, b] = await pair(open)
  await write([a, b], ['one', 'two', 'child', 'three'])
  await cursor(a, 'child', 0)
  await a.page.keyboard.press('Tab')
  await converge([a, b], ['one', 'two', '  child', 'three'])
  await concurrently([a, b], join(a, 'two'), async () => {
    await cursor(b, 'two', 0)
    await b.page.keyboard.press('ControlOrMeta+Shift+ArrowDown')
  })
  await converge([a, b], ['onetwo', 'three', 'child'])
})

for (const { title, before, move, alice, bob, after } of [
  { title: 'a division and typing at the end', before: ['Hello world'], alice: (a) => divide(a, 'Hello world', 6), bob: (b) => append(b, 'Hello world', '!'), after: ['Hello ', 'world!'] },
  { title: 'a join and typing in the joined block', before: ['Hello', 'world'], alice: (a) => join(a, 'world'), bob: (b) => append(b, 'world', '!'), after: ['Helloworld!'] },
  { title: 'two divisions of the same block', before: ['one two three'], alice: (a) => divide(a, 'one two three', 4), bob: (b) => divide(b, 'one two three', 8), after: ['one ', 'two ', 'three'] },
  { title: 'a join to a moved block and typing in the joined block', before: ['red', 'green', 'blue'], move: 'blue', alice: (a) => join(a, 'green'), bob: (b) => append(b, 'green', '!'), after: ['red', 'bluegreen!'] },
]) {
  test(`collaborators keep their edits under ${title}`, async ({ open }) => {
    const [a, b] = await pair(open)
    await write([a, b], before)
    if (move) {
      await cursor(a, move)
      await a.page.keyboard.press('ControlOrMeta+Shift+ArrowUp')
      const moved = [...before]
      const at = moved.indexOf(move)
      moved.splice(at - 1, 2, move, moved[at - 1])
      await converge([a, b], moved)
    }
    await concurrently([a, b], alice(a), bob(b))
    await converge([a, b], after)
  })
}

test('a Viewer follows the edits of the others and makes none', async ({ open }) => {
  const [a, b] = await pair(open, 'Viewer')
  await write([a, b], ['Hello'])
  await b.page.locator('.bn-inline-content').first().click()
  await b.page.keyboard.type('!')
  await a.page.keyboard.type(' world')
  await converge([a, b], ['Hello world'])
})

test('a client that loses its connection is read-only, then joins again and keeps the edits Editing never got', async ({ open }) => {
  const [a, b] = await pair(open)
  await write([a, b], ['Hello'])
  await cursor(a, 'Hello')
  a.drop()
  await a.page.keyboard.type(' world')
  a.cut()
  await expect(a.page.getByRole('status')).toHaveText('The connection to Gotion was lost: the page is read-only until it is back.')
  await expect(editor(a.page)).toHaveAttribute('contenteditable', 'false')
  await cursor(b, 'Hello', 0)
  await b.page.keyboard.type('Oh, ')
  await converge([b], ['Oh, Hello'])

  a.restore()
  await expect(editor(a.page)).toHaveAttribute('contenteditable', 'true')
  await expect(a.page.getByRole('status')).toHaveCount(0)
  await converge([a, b], ['Oh, Hello world'])
})
