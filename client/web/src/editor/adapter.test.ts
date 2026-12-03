// @vitest-environment jsdom
import { BlockNoteEditor } from '@blocknote/core'
import {
  idKey,
  keyBetween,
  PROTOCOL_VERSION as version,
  Replica,
  type Id,
  type InsertBlock,
  type InsertText,
  type JoinBlock,
  type MoveBlock,
  type Operation,
  type ShownBlock,
  type TreePlace,
} from '@gotion/crdt'
import { expect, test } from 'vitest'
import { Adapter, cursorOf, editorBlocks, track, type Editor } from './adapter'
import { schema } from './schema'

/** Another collaborator, replica 1, who makes the page the tests start from; the user of the editor is replica 2. */
class Writer {
  readonly replica = new Replica()

  #make<T extends Operation>(build: (id: Id) => T, number = 1): T {
    const operation = build({ replica: number, counter: this.replica.counter + 1 })
    this.replica.apply(operation)
    return operation
  }

  /** A block with `text`, with its marker right after `after`, at `place`. */
  block(after: Id | null, place: TreePlace, text: string): { block: InsertBlock; text: InsertText } {
    const block = this.#make((id) => ({ type: 'insertBlock', version, id, at: this.replica.positionAfter(after), place, content: { type: 'text' } }))
    return { block, text: this.#make((id) => ({ type: 'insertText', version, id, at: this.replica.positionAfter(block.id), text })) }
  }

  move(block: Id, place: TreePlace): MoveBlock {
    return this.#make((id) => ({ type: 'moveBlock', version, id, block, place }))
  }

  /** Joins `block` with its join point right after `after`; a join made at the same time as an insertion there by replica 3 comes first. */
  join(block: Id, after: Id, at = this.replica.positionAfter(after)): JoinBlock {
    return this.#make((id) => ({ type: 'joinBlock', version, id, block, at }))
  }

  /** Types `text` right after `after` as replica 3, at the position `at` if given, as when it did not see what was put there meanwhile. */
  type(after: Id, text: string, at = this.replica.positionAfter(after)): InsertText {
    return this.#make((id) => ({ type: 'insertText', version, id, at, text }), 3)
  }
}

/** A page of one block per text, typed one after the other at the top of the page. */
function page(...texts: string[]) {
  const writer = new Writer()
  const blocks = new Map<string, { block: InsertBlock; text: InsertText }>()
  let after: Id | null = null
  let key: string | null = null
  for (const text of texts) {
    key = keyBetween(key, null)
    const made = writer.block(after, { parent: null, key }, text)
    blocks.set(text, made)
    after = { replica: made.text.id.replica, counter: made.text.id.counter + [...text].length - 1 }
  }
  const find = (name: string) => {
    const found = blocks.get(name)
    if (found === undefined) {
      throw new Error(name)
    }
    return found
  }
  return {
    writer,
    /** The id of the block named by its text. */
    block: (name: string): Id => find(name).block.id,
    place: (name: string): TreePlace => find(name).block.place,
    /** The id of the character at `index` of the text of the block named `name`. */
    char: (name: string, index: number): Id => ({ replica: 1, counter: find(name).text.id.counter + index }),
  }
}

/** The editor of the user on the page of `writer`, with the operations its changes make. */
function open(writer: Writer) {
  const replica = writer.replica
  const editor: Editor = BlockNoteEditor.create({ schema, initialContent: editorBlocks(replica.blocks()) })
  editor.mount(document.body.appendChild(document.createElement('div')))
  const adapter = new Adapter(replica, 2)
  const made: Operation[] = []
  track(editor, adapter, (operations) => made.push(...operations))
  const tiptap = editor._tiptapEditor
  return {
    editor,
    replica,
    /** The operations made since the last call, after checking that the replica shows what the editor shows. */
    made: (): Operation[] => {
      expect(adapter.edit(editor.document, cursorOf(editor))).toEqual([])
      expect(texts(replica.blocks())).toEqual(texts(editor.document))
      return made.splice(0)
    },
    /** Puts the cursor after `offset` characters of the block with the key of `block`, or selects up to `to` characters of it. */
    cursor: (block: Id, offset: number, to = offset) => {
      editor.setTextCursorPosition(idKey(block), 'start')
      const start = editor.prosemirrorState.selection.from
      tiptap.commands.setTextSelection({ from: start + offset, to: start + to })
    },
    press: (key: string) => tiptap.commands.keyboardShortcut(key),
    type: (text: string) => tiptap.commands.insertContent(text),
  }
}

type Shown = readonly (string | Shown)[]

/** The text of each block, followed by the blocks nested in it, if any, in an array, from the replica or the editor. */
function texts(blocks: readonly (ShownBlock | Editor['document'][number])[]): Shown {
  return blocks.flatMap((block) => {
    const text =
      'elements' in block
        ? block.text.map((span) => span.text).join('')
        : Array.isArray(block.content)
          ? block.content.map((item) => (item.type === 'link' ? item.content.map((styled) => styled.text).join('') : item.text)).join('')
          : ''
    return block.children.length === 0 ? [text] : [text, texts(block.children)]
  })
}

test('the editor opened on the page makes no operation', () => {
  const p = page('Hello', 'world')
  const e = open(p.writer)
  expect(e.made()).toEqual([])
})

test('typing inserts the characters right after the one before the cursor, also among repeated characters', () => {
  const p = page('aa')
  const e = open(p.writer)
  e.cursor(p.block('aa'), 0)
  e.type('a')
  const [typed] = e.made() as [InsertText]

  expect(typed).toMatchObject({ type: 'insertText', id: { replica: 2 }, text: 'a' })
  expect(e.replica.blocks()[0]?.elements[0]?.id).toEqual(typed.id)
})

test('deleting characters deletes their ids, the one where the cursor is among repeated characters', () => {
  const p = page('abbbcd')
  const e = open(p.writer)
  e.cursor(p.block('abbbcd'), 2, 3)
  e.press('Backspace')
  e.cursor(p.block('abbbcd'), 2, 4)
  e.press('Delete')

  expect(e.made()).toEqual([
    { type: 'deleteText', version, id: expect.anything(), ranges: [{ ...p.char('abbbcd', 2), length: 1 }] },
    { type: 'deleteText', version, id: expect.anything(), ranges: [{ ...p.char('abbbcd', 3), length: 2 }] },
  ])
  expect(texts(e.replica.blocks())).toEqual(['abd'])
})

test('Enter inside a block divides it: the new block takes the rest of its text, its key, and the blocks the editor nests in it', () => {
  const p = page('Hello world', 'child')
  p.writer.move(p.block('child'), { parent: p.block('Hello world'), key: 'a0' })
  const e = open(p.writer)
  const at = e.replica.positionAfter(p.char('Hello world', 5))
  e.cursor(p.block('Hello world'), 6)
  e.press('Enter')
  const [divided, moved] = e.made() as [InsertBlock, MoveBlock]

  expect(divided).toEqual({ type: 'insertBlock', version, id: divided.id, at, place: p.place('Hello world'), content: { type: 'text' } })
  expect(moved).toEqual({ type: 'moveBlock', version, id: moved.id, block: p.block('child'), place: { parent: divided.id, key: 'a0' } })
  expect(texts(e.replica.blocks())).toEqual(['Hello ', 'world', ['child']])
})

test('Enter over a selection divides the block after it and deletes what it covered, so the rest keeps its characters', () => {
  const p = page('Hello big world')
  const e = open(p.writer)
  const at = e.replica.positionAfter(p.char('Hello big world', 9))
  e.cursor(p.block('Hello big world'), 6, 10)
  e.press('Enter')

  expect(e.made()).toMatchObject([
    { type: 'insertBlock', at },
    { type: 'deleteText', ranges: [{ ...p.char('Hello big world', 6), length: 4 }] },
  ])
  expect(texts(e.replica.blocks())).toEqual(['Hello ', 'world'])
})

test('Enter at the start of a block inserts an empty block before it, with its key and its marker right before its own', () => {
  const p = page('Hello', 'world')
  const e = open(p.writer)
  e.cursor(p.block('world'), 0)
  e.press('Enter')
  const [inserted] = e.made() as [InsertBlock]

  expect(inserted).toMatchObject({ type: 'insertBlock', place: p.place('world'), content: { type: 'text' } })
  expect(e.replica.precedes(p.char('Hello', 4), inserted.id) && e.replica.precedes(inserted.id, p.block('world'))).toBe(true)
  expect(texts(e.replica.blocks())).toEqual(['Hello', '', 'world'])
})

test('Backspace at the start of a block joins it where a character typed at the end of the block before would go', () => {
  const p = page('Hello', 'world')
  const e = open(p.writer)
  const at = e.replica.positionAfter(p.char('Hello', 4))
  e.cursor(p.block('world'), 0)
  e.press('Backspace')

  expect(e.made()).toEqual([{ type: 'joinBlock', version, id: expect.anything(), block: p.block('world'), at }])
  expect(texts(e.replica.blocks())).toEqual(['Helloworld'])
})

test('Tab nests a block in the one before, Shift+Tab takes it back out after it', () => {
  const p = page('red', 'green', 'blue')
  const e = open(p.writer)
  e.cursor(p.block('green'), 1)
  e.press('Tab')
  const [nested] = e.made() as [MoveBlock]
  e.press('Shift-Tab')
  const [unnested] = e.made() as [MoveBlock]

  expect(nested).toMatchObject({ type: 'moveBlock', block: p.block('green'), place: { parent: p.block('red'), key: 'a0' } })
  expect(unnested).toMatchObject({ type: 'moveBlock', block: p.block('green'), place: { parent: null, key: keyBetween(p.place('red').key, p.place('blue').key) } })
  expect(texts(e.replica.blocks())).toEqual(['red', 'green', 'blue'])
})

test('changing the type of a block, or a field of its type, updates its content', () => {
  const p = page('Title', 'task')
  const e = open(p.writer)
  e.editor.updateBlock(idKey(p.block('Title')), { type: 'heading', props: { level: 2 } })
  e.editor.updateBlock(idKey(p.block('task')), { type: 'checkListItem', props: { checked: true } })

  expect(e.made()).toMatchObject([
    { type: 'updateBlock', block: p.block('Title'), content: { type: 'heading', level: 2 } },
    { type: 'updateBlock', block: p.block('task'), content: { type: 'toDo', checked: true } },
  ])
})

test('a block turned into a page block is deleted, and a page block inserted in its place, since no block becomes one', () => {
  const p = page('red', '', 'blue')
  const e = open(p.writer)
  e.editor.updateBlock(idKey(p.block('')), { type: 'pageBlock', props: { subPage: 'page-2' } })
  const made = e.made()

  expect(made).toMatchObject([
    { type: 'insertBlock', content: { type: 'pageBlock', subPage: 'page-2' } },
    { type: 'deleteBlock', block: p.block('') },
  ])
  expect(e.replica.blocks().map((block) => block.content.type)).toEqual(['text', 'pageBlock', 'text'])
})

test('a block moved between two siblings with the same key first gives one of them a key of its own', () => {
  const p = page('Hello world', 'last')
  const e = open(p.writer)
  e.cursor(p.block('Hello world'), 6)
  e.press('Enter')
  const [divided] = e.made() as [InsertBlock]
  e.cursor(p.block('last'), 0)
  e.editor.moveBlocksUp()
  const [own, moved] = e.made() as [MoveBlock, MoveBlock]

  const key = p.place('Hello world').key
  expect(own).toMatchObject({ type: 'moveBlock', block: divided.id, place: { parent: null } })
  expect(moved).toMatchObject({ type: 'moveBlock', block: p.block('last'), place: { parent: null } })
  expect(key < moved.place.key && moved.place.key < own.place.key).toBe(true)
  expect(texts(e.replica.blocks())).toEqual(['Hello ', 'last', 'world'])
})

test('Enter in nested joined texts takes one more block for what follows each join point the cursor is in', () => {
  const p = page('ab', 'cd', 'ef')
  const w = p.writer
  // "ef" joined at the end of "cd" while replica 3 types "!" there, then "cd" at the end of "ab" while it types "?" there
  const afterD = w.replica.positionAfter(p.char('cd', 1))
  w.join(p.block('ef'), p.char('cd', 1), afterD)
  w.type(p.char('cd', 1), '!', afterD)
  const afterB = w.replica.positionAfter(p.char('ab', 1))
  w.join(p.block('cd'), p.char('ab', 1), afterB)
  w.type(p.char('ab', 1), '?', afterB)
  const e = open(w)
  expect(texts(e.replica.blocks())).toEqual(['abcdef!?'])
  e.cursor(p.block('ab'), 5)
  e.press('Enter')

  expect(e.made().map((operation) => operation.type)).toEqual(['insertBlock', 'insertBlock', 'joinBlock', 'insertBlock', 'joinBlock'])
  expect(texts(e.replica.blocks())).toEqual(['abcde', 'f!?'])
})

test('a block placed next to a block nested in a joined one goes under that block, where it shows', () => {
  const p = page('red', 'green', 'blue', 'pink')
  p.writer.move(p.block('blue'), { parent: p.block('green'), key: 'a0' })
  p.writer.join(p.block('green'), p.char('red', 2))
  const e = open(p.writer)
  expect(texts(e.replica.blocks())).toEqual(['redgreen', 'blue', 'pink'])
  e.cursor(p.block('blue'), 4)
  e.press('Enter')
  const [inserted] = e.made() as [InsertBlock]
  e.cursor(p.block('pink'), 0)
  e.editor.moveBlocksUp()
  e.editor.moveBlocksUp()
  const moves = e.made() as MoveBlock[]

  expect(inserted.place).toEqual({ parent: p.block('green'), key: 'a0' })
  expect(moves.at(-1)?.place).toEqual({ parent: null, key: keyBetween(p.place('red').key, p.place('green').key) })
  expect(texts(e.replica.blocks())).toEqual(['redgreen', 'pink', 'blue', ''])
})

test('a block divided in a text joined to it from earlier in the sequence takes a key of its own after it', () => {
  const p = page('cd', 'ab')
  p.writer.move(p.block('ab'), { parent: null, key: keyBetween(null, p.place('cd').key) })
  p.writer.join(p.block('cd'), p.char('ab', 1))
  const e = open(p.writer)
  e.cursor(p.block('ab'), 3)
  e.press('Enter')
  const [divided] = e.made() as [InsertBlock]

  expect(divided.place.key > keyBetween(null, p.place('cd').key)).toBe(true)
  expect(texts(e.replica.blocks())).toEqual(['abc', 'd'])
})
