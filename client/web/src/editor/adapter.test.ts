// @vitest-environment jsdom
import { BlockNoteEditor } from '@blocknote/core'
import {
  characterCount,
  encodeClientMessage,
  encodeOperation,
  GROWING_MARKS,
  idKey,
  keyBetween,
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION as version,
  Replica,
  type Id,
  type BlockContent,
  type DeleteText,
  type InsertBlock,
  type InsertText,
  type JoinBlock,
  type Mark,
  type MoveBlock,
  type Operation,
  type SetMark,
  type ShownBlock,
  type Styles,
  type TreePlace,
} from '@gotion/crdt'
import { Fragment, Slice } from 'prosemirror-model'
import { NodeSelection } from 'prosemirror-state'
import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { expect, test, vi } from 'vitest'
import { Adapter, cursorOf, editorBlocks, selectionOf, track, type Editor } from './adapter'
import { extensions, schema } from './schema'

// ProseMirror creates one for a paste that comes without an event, as BlockNote makes it, and jsdom has none
globalThis.ClipboardEvent ??= class extends Event {} as unknown as typeof ClipboardEvent

/** Another collaborator, replica 1, who makes the page the tests start from; the user of the editor is replica 2. */
class Writer {
  readonly replica = new Replica()
  /** The operations it made, in their order. */
  readonly operations: Operation[] = []

  #make<T extends Operation>(build: (id: Id) => T, number = 1): T {
    const operation = build({ replica: number, counter: this.replica.counter + 1 })
    this.replica.apply(operation)
    this.operations.push(operation)
    return operation
  }

  /** A block with `content`, with its marker right after `after`, at `place`. */
  insert(after: Id | null, place: TreePlace, content: BlockContent = { type: 'text' }): InsertBlock {
    return this.#make((id) => ({ type: 'insertBlock', version, id, at: this.replica.positionAfter(after), place, content }))
  }

  /** A block with `text`, with its marker right after `after`, at `place`. */
  block(after: Id | null, place: TreePlace, text: string): { block: InsertBlock; text: InsertText } {
    const block = this.insert(after, place)
    return { block, text: this.#make((id) => ({ type: 'insertText', version, id, at: this.replica.positionAfter(block.id), text })) }
  }

  update(block: Id, content: BlockContent): void {
    this.#make((id) => ({ type: 'updateBlock', version, id, block, content }))
  }

  delete(block: Id): void {
    this.#make((id) => ({ type: 'deleteBlock', version, id, block }))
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

  /** Deletes the characters `ids`. */
  erase(...ids: Id[]): DeleteText {
    return this.#make((id) => ({ type: 'deleteText', version, id, ranges: ids.map((char) => ({ ...char, length: 1 })) }))
  }

  /** Puts the style `mark` on the characters from `first` to `last`, a link with `url`, or takes it off when `url` is `null`. */
  style(mark: Mark, first: Id, last: Id, url?: string | null): SetMark {
    const { start, end } = this.replica.anchors(mark, first, last)
    return this.#make((id) => ({ type: 'setMark', version, id, mark, applied: url !== null, ...(typeof url === 'string' && { url }), start, end }))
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

/**
 * The editor of the user on the page of `writer`, with the operations its changes make. With `own`, the user has a
 * replica of their own, which gets what the writer does through `receive`, while the writer gets what the user does;
 * otherwise the two share the replica.
 */
function open(writer: Writer, own = false) {
  const replica = own ? new Replica() : writer.replica
  if (own) {
    writer.operations.forEach((operation) => replica.apply(operation))
  }
  const editor: Editor = BlockNoteEditor.create({ schema, extensions, initialContent: editorBlocks(replica.blocks()) })
  // BlockNote renders a page block to copy it, which BlockNoteView lets it do in the app
  editor.elementRenderer = (node, container) => flushSync(() => createRoot(container).render(createElement(MemoryRouter, null, node)))
  editor.mount(document.body.appendChild(document.createElement('div')))
  const adapter = new Adapter(replica, 2)
  const made: Operation[] = []
  let delivered = writer.operations.length
  track(editor, adapter, (operations) => {
    made.push(...operations)
    if (own) {
      operations.forEach((operation) => writer.replica.apply(operation))
    }
  })
  const tiptap = editor._tiptapEditor
  /** The position of the container of the block with the key of `block`. */
  const containerOf = (block: Id) => {
    let at = -1
    tiptap.state.doc.descendants((node, position) => {
      if (node.type.name === 'blockContainer' && node.attrs['id'] === idKey(block)) {
        at = position
      }
      return at === -1
    })
    return at
  }
  /** The position `offset` characters into the text of the block with the key of `block`. */
  const position = (block: Id, offset: number) => {
    editor.setTextCursorPosition(idKey(block), 'start')
    return editor.prosemirrorState.selection.from + offset
  }
  return {
    editor,
    replica,
    adapter,
    /** The operations made since the last call. */
    sent: (): Operation[] => made.splice(0),
    /** The operations made since the last call, after checking that the replica shows what the editor shows. */
    made: (): Operation[] => {
      expect(adapter.edit(editor.document, cursorOf(editor))).toEqual([])
      expect(texts(replica.blocks())).toEqual(texts(editor.document))
      expect(styled(replica.blocks())).toEqual(styled(editor.document))
      return made.splice(0)
    },
    /** Delivers what the writer did since the last call, then checks that the editor shows what the replica shows, and that it made no operation. */
    receive: () => {
      const before = made.length
      adapter.receive(editor, writer.operations.slice(delivered))
      delivered = writer.operations.length
      expect(made).toHaveLength(before)
      expect(adapter.edit(editor.document, cursorOf(editor))).toEqual([])
      expect(shape(editor.document)).toEqual(shape(editorBlocks(replica.blocks())))
      expect(styled(editor.document)).toEqual(styled(replica.blocks()))
    },
    /** Puts the cursor after `offset` characters of the block with the key of `block`, or selects up to `to` characters of it. */
    cursor: (block: Id, offset: number, to = offset) => {
      const start = position(block, 0)
      tiptap.commands.setTextSelection({ from: start + offset, to: start + to })
    },
    /** Selects from `offset` characters into the block with the key of `block` to `toOffset` characters into `to`. */
    select: (block: Id, offset: number, to: Id, toOffset: number) => {
      tiptap.commands.setTextSelection({ from: position(block, offset), to: position(to, toOffset) })
    },
    /**
     * Presses `keys`, such as `Mod-b`, as a browser does, with a keydown on the editor: the keyboardShortcut command of
     * Tiptap maps each step of the shortcut through those before it, which can drop one, and loses the cursor it sets.
     */
    press: (keys: string) => {
      const [key, ...modifiers] = keys.split(/-(?!$)/u).reverse()
      const down = { ctrlKey: modifiers.includes('Mod'), shiftKey: modifiers.includes('Shift'), bubbles: true, cancelable: true }
      tiptap.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key, ...down }))
    },
    type: (text: string) => tiptap.commands.insertContent(text),
    /** Types `text` as a keyboard does, through the input rules of the editor, such as its Markdown shortcuts. */
    input: (text: string) => {
      const view = tiptap.view
      const { from, to } = view.state.selection
      const typed = () => view.state.tr.insertText(text, from, to)
      if (view.someProp('handleTextInput', (handle) => handle(view, from, to, text, typed)) !== true) {
        view.dispatch(typed())
      }
    },
    /** Shows the page block with the key of `block` as React does in the app: a link to its sub-page with its title. */
    show: (block: Id, title: string, href: string) => {
      tiptap.view.dom.querySelector(`[data-node-type="blockContainer"][data-id="${idKey(block)}"] > *`)!.innerHTML =
        `<a class="page-block" contenteditable="false" href="${href}"><span class="page-block-title"><svg></svg> ${title}</span></a>`
    },
    /** Selects the block with the key of `block` whole, as a click on a page block does. */
    selectBlock: (block: Id) => tiptap.commands.setNodeSelection(containerOf(block) + 1),
    /** Copies or cuts the selection, as the event of a browser does: what the editor wrote to the clipboard, by its type. */
    clip: (kind: 'copy' | 'cut'): Record<string, string> => {
      const data: Record<string, string> = {}
      const clipboardData = {
        get types() {
          return Object.keys(data)
        },
        setData: (type: string, value: string) => (data[type] = value),
        getData: (type: string) => data[type] ?? '',
        clearData: () => Object.keys(data).forEach((type) => delete data[type]),
      }
      tiptap.view.dom.dispatchEvent(Object.assign(new Event(kind, { bubbles: true, cancelable: true }), { clipboardData }))
      return data
    },
    /**
     * Drags the block with the key of `dragged` as the side menu of BlockNote does, which selects the whole block and
     * always marks the drag as a move, and drops it `offset` characters into the block with the key of `to`, holding the
     * key that copies (Ctrl, Alt on a Mac) if `copy`: ProseMirror reads the keys of the drop to move or copy.
     */
    drop: (dragged: Id, to: Id, offset: number, copy = false) => {
      const view = tiptap.view
      const at = position(to, offset)
      const selection = NodeSelection.create(view.state.doc, containerOf(dragged))
      view.dispatch(view.state.tr.setSelection(selection))
      // From the side menu, beside the text: the editor knows the drag starts in it, and keeps the ids of what it moves
      view.dom.parentElement!.dispatchEvent(new Event('dragstart', { bubbles: true }))
      view.dragging = { slice: selection.content(), move: true }
      // jsdom has no layout: the drop lands at `at`, and the selection it leaves scrolls nowhere
      view.posAtCoords = () => ({ pos: at, inside: -1 })
      view.coordsAtPos = () => ({ left: 0, right: 0, top: 0, bottom: 0 })
      // The types the side menu writes, without which BlockNote takes the drop for a file it cannot insert
      const dataTransfer = { types: ['blocknote/html', 'text/html', 'text/plain'], getData: () => '' }
      view.dom.dispatchEvent(Object.assign(new Event('drop', { bubbles: true, cancelable: true }), { dataTransfer, clientX: 0, clientY: 0, ctrlKey: copy }))
    },
    /** Pastes `data`, the content of the clipboard by its type, as the paste event of a browser does. */
    paste: (data: Readonly<Record<string, string>>) => {
      const clipboardData = { types: Object.keys(data), getData: (type: string) => data[type] ?? '' }
      tiptap.view.dom.dispatchEvent(Object.assign(new Event('paste', { bubbles: true, cancelable: true }), { clipboardData }))
    },
    /**
     * Starts the composition of an input method at the cursor, which must be inside a text, as a browser does: the input
     * method writes into the text node of the DOM where the cursor is, and ProseMirror reads what it wrote.
     */
    compose: () => {
      const view = tiptap.view
      const observer = (view as unknown as { domObserver: { flush(): void } }).domObserver
      view.dom.dispatchEvent(new CompositionEvent('compositionstart'))
      const { node, offset } = view.domAtPos(view.state.selection.from)
      let written = ''
      return {
        /** Writes `text` in place of what the composition wrote so far, into the same text node. */
        write: (text: string) => {
          ;(node as Text).replaceData(offset, written.length, text)
          written = text
          document.getSelection()?.collapse(node, offset + text.length)
          observer.flush()
        },
        /**
         * Ends the composition with `compositionend`, or with a key pressed outside it, which ends it with no such event,
         * and waits for ProseMirror to end it as well, 20 ms after the event, and for the adapter to see it.
         */
        end: async (by: 'compositionend' | 'keydown' = 'compositionend') => {
          view.dom.dispatchEvent(by === 'compositionend' ? new CompositionEvent(by, { data: written }) : new KeyboardEvent(by, { isComposing: false }))
          await new Promise((resolve) => setTimeout(resolve, 100))
        },
      }
    },
  }
}

type Shown = readonly (string | Shown)[]

type Shape = { readonly type: string | undefined; readonly props: object; readonly text: string; readonly children: readonly Shape[] }

/** The type, the fields and the text of each block, with the blocks nested in it, of the editor or of the blocks it opens with. */
function shape(blocks: readonly { type?: string; props?: object; content?: unknown; children?: readonly unknown[] }[]): Shape[] {
  return blocks.map((block) => ({
    type: block.type,
    props: block.props ?? {},
    text: typeof block.content === 'string' ? block.content : texts([{ ...block, children: [] } as unknown as Editor['document'][number]]).join(''),
    children: shape((block.children ?? []) as typeof blocks),
  }))
}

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

/**
 * The text of each block that has some, as runs of characters with the same styles, named as the CRDT names them,
 * followed by those of the blocks nested in it, from the replica or the editor. A character in inline code shows no
 * other style, as in the editor, whose inline code excludes the others.
 */
function styled(blocks: readonly (ShownBlock | Editor['document'][number])[]): (readonly [string, Styles])[][] {
  const names = { bold: 'bold', italic: 'italic', strike: 'strikethrough', code: 'code' } as const
  return blocks.flatMap((block) => {
    const runs: (readonly [string, Styles])[] =
      'elements' in block
        ? block.text.map(({ text, styles }) => [text, styles.code === true ? { code: true } : styles] as const)
        : (Array.isArray(block.content) ? block.content : []).flatMap((item) => {
            const texts = item.type === 'link' ? item.content : [item]
            return texts.map(({ text, styles }) => {
              const marks = Object.fromEntries(Object.keys(styles).map((style) => [names[style as keyof typeof names], true]))
              return [text, item.type === 'link' ? { ...marks, link: item.href } : marks] as const
            })
          })
    const merged: [string, Styles][] = []
    // A line break shows no style
    for (const [text, styles] of runs.flatMap(([text, styles]) => text.split(/(\n)/u).flatMap((part) => (part === '' ? [] : [[part, part === '\n' ? {} : styles] as const])))) {
      const last = merged.at(-1)
      if (last !== undefined && JSON.stringify(Object.entries(last[1]).sort()) === JSON.stringify(Object.entries(styles).sort())) {
        last[0] += text
      } else {
        merged.push([text, styles])
      }
    }
    return merged.length === 0 ? styled(block.children) : [merged, ...styled(block.children)]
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

test('Enter in a block with nested blocks reads the text of each block once, and again only that of the block it divides', () => {
  const p = page('Hello world', 'one', 'two', 'three')
  let key: string | null = null
  for (const name of ['one', 'two', 'three']) {
    key = keyBetween(key, null)
    p.writer.move(p.block(name), { parent: p.block('Hello world'), key })
  }
  const e = open(p.writer)
  const read = vi.spyOn(e.replica, 'block')
  const whole = vi.spyOn(e.replica, 'blocks')
  e.cursor(p.block('Hello world'), 6)
  e.press('Enter')
  const [divided, ...moved] = e.sent() as [InsertBlock, ...MoveBlock[]]

  expect(moved.map((move) => move.block)).toEqual([p.block('one'), p.block('two'), p.block('three')])
  expect(whole).not.toHaveBeenCalled()
  const reads = Map.groupBy(read.mock.calls, ([block]) => idKey(block))
  expect(new Map([...reads].map(([block, calls]) => [block, calls.length]))).toEqual(
    new Map([
      [idKey(p.block('Hello world')), 2],
      [idKey(p.block('one')), 1],
      [idKey(p.block('two')), 1],
      [idKey(p.block('three')), 1],
      [idKey(divided.id), 1],
    ]),
  )
  expect(e.made()).toEqual([])
  expect(texts(e.replica.blocks())).toEqual(['Hello ', 'world', ['one', 'two', 'three']])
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

/** "abc", a page block of the sub-page `page-2`, "end" and the paragraphs `after`, typed by the writer. */
function withPageBlock(...after: string[]) {
  const p = page('abc', 'end', ...after)
  const subPage = p.writer.insert(p.char('abc', 2), { parent: null, key: keyBetween(p.place('abc').key, p.place('end').key) }, { type: 'pageBlock', subPage: 'page-2' })
  return { ...p, subPage: subPage.id }
}

const insertsPageBlock = expect.objectContaining({ type: 'insertBlock', content: expect.objectContaining({ type: 'pageBlock' }) })

test('a copied page block pastes as a link to its sub-page, titled as the page block shows it, since a page block holds only a new sub-page', () => {
  const p = withPageBlock()
  const e = open(p.writer)
  e.show(p.subPage, 'Experiments', '/workspaces/w1/pages/page-2')
  e.selectBlock(p.subPage)
  const clipboard = e.clip('copy')
  e.cursor(p.block('end'), 3)
  e.paste(clipboard)

  expect(e.made()).not.toContainEqual(insertsPageBlock)
  expect(e.editor.document.map((block) => block.type)).toEqual(['paragraph', 'pageBlock', 'paragraph', 'paragraph'])
  expect(e.editor.document.at(-1)?.content).toEqual([
    { type: 'link', href: `${location.origin}/workspaces/w1/pages/page-2`, content: [{ type: 'text', text: 'Experiments', styles: {} }] },
  ])
})

test('a copied page block pasted before itself leaves the page block as it is', () => {
  const p = withPageBlock()
  const e = open(p.writer)
  e.show(p.subPage, 'Experiments', '/workspaces/w1/pages/page-2')
  e.selectBlock(p.subPage)
  const clipboard = e.clip('copy')
  e.cursor(p.block('abc'), 3)
  e.paste(clipboard)

  expect(e.made()).not.toContainEqual(expect.objectContaining({ block: p.subPage }))
  expect(e.replica.blocks().map((block) => block.content.type)).toEqual(['text', 'text', 'pageBlock', 'text'])
})

test('a cut page block stays until it is pasted in the same page, where it moves with its sub-page', () => {
  const p = withPageBlock('last')
  const e = open(p.writer)
  e.show(p.subPage, 'Experiments', '/workspaces/w1/pages/page-2')
  e.selectBlock(p.subPage)
  const clipboard = e.clip('cut')
  expect(e.made()).toEqual([])
  expect(texts(e.editor.document)).toEqual(['abc', '', 'end', 'last'])
  expect(clipboard['blocknote/html']).toContain('data-sub-page="page-2"')

  e.cursor(p.block('last'), 4)
  e.paste(clipboard)
  expect(e.made()).toMatchObject([{ type: 'moveBlock', block: p.subPage }])
  expect(texts(e.editor.document)).toEqual(['abc', 'end', 'last', ''])
  // Pasted again, it is a copy
  e.cursor(p.block('abc'), 3)
  e.paste(clipboard)
  expect(e.made()).not.toContainEqual(insertsPageBlock)
  expect(e.replica.blocks().map((block) => block.content.type)).toEqual(['text', 'text', 'text', 'text', 'pageBlock'])
})

test('a page block dragged moves with its sub-page', () => {
  const p = withPageBlock('last')
  const e = open(p.writer)
  e.show(p.subPage, 'Experiments', '/workspaces/w1/pages/page-2')
  e.drop(p.subPage, p.block('last'), 4)

  expect(e.made()).toMatchObject([{ type: 'moveBlock', block: p.subPage }])
  expect(e.editor.document.map((block) => block.type)).toEqual(['paragraph', 'paragraph', 'paragraph', 'pageBlock'])
})

test('a page block dragged with the key that copies drops as a link to its sub-page, and stays where it was', () => {
  const p = withPageBlock('last')
  const e = open(p.writer)
  e.show(p.subPage, 'Experiments', '/workspaces/w1/pages/page-2')
  e.drop(p.subPage, p.block('last'), 4, true)

  expect(e.made()).not.toContainEqual(insertsPageBlock)
  expect(e.editor.document.map((block) => block.type)).toEqual(['paragraph', 'pageBlock', 'paragraph', 'paragraph', 'paragraph'])
  expect(e.editor.document.at(-1)?.content).toEqual([
    { type: 'link', href: `${location.origin}/workspaces/w1/pages/page-2`, content: [{ type: 'text', text: 'Experiments', styles: {} }] },
  ])
})

test('a page block pasted from a clipboard that does not say where its sub-page is leaves an empty block in its place', () => {
  const p = withPageBlock()
  const e = open(p.writer)
  e.selectBlock(p.subPage)
  const clipboard = e.clip('copy')
  e.cursor(p.block('end'), 3)
  e.paste({ ...clipboard, 'gotion/sub-pages': '{"page-2":{"title":""}}' })

  expect(e.made()).toMatchObject([{ type: 'insertBlock', content: { type: 'text' } }])
  expect(texts(e.editor.document)).toEqual(['abc', '', 'end', ''])
})

test('a cut across text and a page block deletes the text and leaves the page block', () => {
  const p = withPageBlock()
  const e = open(p.writer)
  e.select(p.block('abc'), 1, p.block('end'), 2)
  e.clip('cut')

  expect(e.made()).not.toContainEqual(expect.objectContaining({ block: p.subPage }))
  expect(texts(e.editor.document)).toEqual(['a', '', 'd'])
  expect(e.editor.document[1]?.type).toBe('pageBlock')
})

test('a cut of the whole page deletes its text and leaves its page blocks', () => {
  const p = withPageBlock()
  const e = open(p.writer)
  e.editor._tiptapEditor.commands.selectAll()
  e.clip('cut')

  expect(e.made()).not.toContainEqual(expect.objectContaining({ block: p.subPage }))
  expect(e.editor.document.map((block) => block.type)).toEqual(['pageBlock'])
})

test('a cut of text in a block nested in a page block cuts that text, and leaves the page block', () => {
  const p = withPageBlock()
  const nested = p.writer.block(p.subPage, { parent: p.subPage, key: keyBetween(null, null) }, 'nested')
  const e = open(p.writer)
  e.select(nested.block.id, 1, nested.block.id, 4)
  e.clip('cut')

  expect(e.made()).toMatchObject([{ type: 'deleteText' }])
  expect(texts(e.editor.document)).toEqual(['abc', '', ['ned'], 'end'])
})

test('deleting a page block asks the user to confirm, since its sub-page goes with it for good', () => {
  const p = withPageBlock()
  const e = open(p.writer)
  const confirm = vi.fn(() => false)
  vi.stubGlobal('confirm', confirm)
  e.editor.removeBlocks([idKey(p.subPage)])
  expect(confirm).toHaveBeenCalledOnce()
  expect(e.made()).toEqual([])
  expect(e.editor.document[1]?.type).toBe('pageBlock')

  confirm.mockReturnValue(true)
  e.editor.removeBlocks([idKey(p.subPage)])
  expect(e.made()).toMatchObject([{ type: 'deleteBlock', block: p.subPage }])
})

test('a page block someone else deletes asks the user nothing', () => {
  const p = withPageBlock()
  const e = open(p.writer, true)
  const confirm = vi.fn(() => false)
  vi.stubGlobal('confirm', confirm)
  p.writer.delete(p.subPage)
  e.receive()
  expect(confirm).not.toHaveBeenCalled()
})

test('undo of a deletion brings back the text but not a page block, whose sub-page is gone for good', () => {
  const p = withPageBlock()
  const e = open(p.writer)
  vi.stubGlobal('confirm', () => true)
  e.select(p.block('abc'), 1, p.block('end'), 2)
  e.input('x')
  expect(e.made()).toContainEqual(expect.objectContaining({ type: 'deleteBlock', block: p.subPage }))

  e.editor.undo()
  expect(e.made()).not.toContainEqual(insertsPageBlock)
  expect(texts(e.editor.document)).toEqual(['abc', 'end'])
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

test('Enter that gives a join point to the new block, so that another join of the same block takes effect, leaves the replica showing what the editor shows', () => {
  const p = page('gh', 'ef', 'abcd')
  const w = p.writer
  // "abcd" joined at the end of "ef"; then "ef" after "b", which shows nothing since it would show "ef" inside itself;
  // then "ef" at the end of "gh", which shows it there
  w.join(p.block('abcd'), p.char('ef', 1))
  w.join(p.block('ef'), p.char('abcd', 1))
  w.join(p.block('ef'), p.char('gh', 1))
  const e = open(w)
  expect(texts(e.replica.blocks())).toEqual(['ghefabcd'])
  e.cursor(p.block('gh'), 6)
  e.press('Enter')

  // The new block takes the join point after "b", so "ef" would show there; the adapter joins the text again as the editor shows it
  e.made()
  expect(texts(e.replica.blocks())).toEqual(['ghefab', 'cd'])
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

test('Backspace over a selection across blocks joins the block where it ends, and deletes those between and what it covered', () => {
  const p = page('abc', 'def', 'ghi')
  const e = open(p.writer)
  e.select(p.block('abc'), 1, p.block('ghi'), 1)
  e.press('Backspace')

  expect(e.made()).toMatchObject([
    { type: 'joinBlock', block: p.block('ghi') },
    { type: 'deleteText', ranges: [{ ...p.char('abc', 1), length: 2 }, { ...p.char('ghi', 0), length: 1 }] },
    { type: 'deleteBlock', block: p.block('def') },
  ])
  expect(texts(e.replica.blocks())).toEqual(['ahi'])
})

test('Enter over a selection across two blocks deletes what it covered, and the second block keeps the rest of its text', () => {
  const p = page('abc', 'def')
  const e = open(p.writer)
  e.select(p.block('abc'), 1, p.block('def'), 1)
  e.press('Enter')

  expect(e.made()).toMatchObject([
    { type: 'deleteText', ranges: [{ ...p.char('abc', 1), length: 2 }] },
    { type: 'deleteText', ranges: [{ ...p.char('def', 0), length: 1 }] },
  ])
  expect(texts(e.replica.blocks())).toEqual(['a', 'ef'])
})

test('a Markdown shortcut that removes the marks around a word deletes the marks and keeps the characters of the word', () => {
  const p = page('x')
  const e = open(p.writer)
  e.cursor(p.block('x'), 1)
  e.type(' **abc*')
  const [typed] = e.made() as [InsertText]
  e.input('*')
  const [, marks] = e.made() as [InsertText, DeleteText]

  // The four asterisks: two before "abc", the one typed with it after and the last one
  expect(marks.ranges).toEqual([
    { replica: 2, counter: typed.id.counter + 1, length: 2 },
    { replica: 2, counter: typed.id.counter + 6, length: 2 },
  ])
  expect(texts(e.replica.blocks())).toEqual(['x abc'])
})

test('Enter before an empty joined text keeps what comes after its join point after the text it will show', () => {
  const p = page('ab', 'cd', '')
  const w = p.writer
  w.join(p.block(''), p.char('cd', 1))
  const outer = w.join(p.block('cd'), p.char('ab', 1))
  w.type(outer.id, '!')
  const e = open(w)
  expect(texts(e.replica.blocks())).toEqual(['abcd!'])
  e.cursor(p.block('ab'), 3)
  e.press('Enter')
  e.made()
  // Typed in the empty block by replica 3, which had not seen the Enter
  w.type(p.block(''), 'X')

  expect(texts(e.replica.blocks())).toEqual(['abc', 'dX!'])
})

test('Enter before a join point followed by another one takes one more block for that other one', () => {
  const p = page('ab', 'cd', 'ef')
  const w = p.writer
  // "cd" and "ef" joined at the end of "ab" at the same time, "ef" moved before "cd" first
  const afterB = w.replica.positionAfter(p.char('ab', 1))
  const first = w.join(p.block('cd'), p.char('ab', 1), afterB)
  w.move(p.block('ef'), { parent: null, key: keyBetween(p.place('ab').key, p.place('cd').key) })
  w.join(p.block('ef'), p.char('ab', 1), afterB)
  const e = open(w)
  expect(texts(e.replica.blocks())).toEqual(['abcdef'])
  const afterFirst = e.replica.positionAfter(first.id)
  const afterD = e.replica.positionAfter(p.char('cd', 1))
  e.cursor(p.block('ab'), 3)
  e.press('Enter')
  const [, extra, joined] = e.made() as [InsertBlock, InsertBlock, JoinBlock]

  expect(extra).toMatchObject({ type: 'insertBlock', at: afterFirst })
  expect(joined).toMatchObject({ type: 'joinBlock', block: extra.id, at: afterD })
  expect(texts(e.replica.blocks())).toEqual(['abc', 'def'])
})

test('a block inserted after a page block goes after the characters typed after the marker of the page block', () => {
  const p = page('abc')
  const w = p.writer
  const subPage = w.insert(p.char('abc', 2), { parent: null, key: keyBetween(p.place('abc').key, null) }, { type: 'pageBlock', subPage: 'page-2' })
  // Typed by replica 3 at the end of "abc", which had not seen the page block
  const bang = w.type(subPage.id, '!')
  const e = open(w)
  expect(texts(e.replica.blocks())).toEqual(['abc!', ''])
  const at = e.replica.positionAfter(bang.id)
  e.editor.insertBlocks([{ type: 'paragraph', content: 'x' }], idKey(subPage.id), 'after')

  expect(e.made()).toMatchObject([{ type: 'insertBlock', at }, { type: 'insertText', text: 'x' }])
  expect(texts(e.replica.blocks())).toEqual(['abc!', '', 'x'])
})

test('a block inserted between two siblings with the same key takes that key too, when its marker comes between theirs', () => {
  const p = page('Hello world')
  const e = open(p.writer)
  e.cursor(p.block('Hello world'), 6)
  e.press('Enter')
  e.made()
  e.editor.insertBlocks([{ type: 'paragraph', content: 'big' }], idKey(p.block('Hello world')), 'after')
  const made = e.made()

  expect(made).toMatchObject([{ type: 'insertBlock', place: p.place('Hello world') }, { type: 'insertText', text: 'big' }])
  expect(texts(e.replica.blocks())).toEqual(['Hello ', 'big', 'world'])
})

test('a code block in a language the editor does not offer shows as plain text, and keeps its language until it changes', () => {
  const p = page('puts 1', 'echo 1')
  p.writer.update(p.block('puts 1'), { type: 'code', language: 'ruby' })
  p.writer.update(p.block('echo 1'), { type: 'code', language: 'text' })
  const e = open(p.writer)
  expect(e.made()).toEqual([])
  e.editor.updateBlock(idKey(p.block('puts 1')), { props: { language: 'python' } })

  expect(e.made()).toMatchObject([{ type: 'updateBlock', block: p.block('puts 1'), content: { type: 'code', language: 'python' } }])
})

test('the empty paragraph BlockNote shows on an empty page is not in the page until something is written in it', () => {
  const w = new Writer()
  const e = open(w)
  expect(e.adapter.edit(e.editor.document, null)).toEqual([])
  e.type('Hi')
  expect(e.made().map((operation) => operation.type)).toEqual(['insertBlock', 'insertText'])
  // The last block deleted by someone else, and then in the editor, which shows an empty paragraph again
  const [block] = e.replica.blocks() as [ShownBlock]
  w.delete(block.block)
  e.editor.removeBlocks([e.editor.document[0]?.id as string])

  expect(e.sent()).toEqual([])
  expect(texts(e.editor.document)).toEqual([''])
})

test('Backspace at the start of a nested block joins it to the block before it, wherever the editor puts the cursor', () => {
  const p = page('abc', 'def', 'ghi')
  p.writer.move(p.block('def'), { parent: p.block('abc'), key: 'a0' })
  const e = open(p.writer)
  e.cursor(p.block('def'), 0)
  e.press('Backspace')

  expect(e.made()).toMatchObject([{ type: 'joinBlock', block: p.block('def') }])
  expect(texts(e.replica.blocks())).toEqual(['abcdef', 'ghi'])
})

test('Delete at the end of a block joins the block nested in it, whose nested blocks show once, and the cursor stays where the two texts meet', () => {
  const p = page('a', 'b', 'c', 'd')
  p.writer.move(p.block('b'), { parent: p.block('a'), key: 'a0' })
  p.writer.move(p.block('c'), { parent: p.block('b'), key: 'a0' })
  const e = open(p.writer)
  const at = e.replica.positionAfter(p.char('a', 0))
  e.cursor(p.block('a'), 1)
  e.press('Delete')

  expect(texts(e.editor.document)).toEqual(['ab', ['c'], 'd'])
  expect(e.made()).toEqual([{ type: 'joinBlock', version, id: expect.anything(), block: p.block('b'), at }])
  e.type('x')
  expect(texts(e.replica.blocks())).toEqual(['axb', ['c'], 'd'])
})

test('Delete at the end of an empty block joins the block nested in it, which keeps its characters', () => {
  const p = page('b', 'c', 'd')
  const empty = p.writer.insert(null, { parent: null, key: keyBetween(null, p.place('b').key) })
  p.writer.move(p.block('b'), { parent: empty.id, key: 'a0' })
  p.writer.move(p.block('c'), { parent: p.block('b'), key: 'a0' })
  const e = open(p.writer)
  const at = e.replica.positionAfter(empty.id)
  e.cursor(empty.id, 0)
  e.press('Delete')

  expect(texts(e.editor.document)).toEqual(['b', ['c'], 'd'])
  expect(e.made()).toEqual([{ type: 'joinBlock', version, id: expect.anything(), block: p.block('b'), at }])
})

test('Delete at the end of a block next to a code block or a page block, whose text cannot join it, changes nothing', () => {
  const p = page('a', 'b', 'c', 'd', 'e')
  p.writer.move(p.block('b'), { parent: p.block('a'), key: 'a0' })
  p.writer.move(p.block('c'), { parent: p.block('b'), key: 'a0' })
  p.writer.update(p.block('b'), { type: 'code' })
  p.writer.update(p.block('d'), { type: 'code' })
  p.writer.insert(p.char('e', 0), { parent: null, key: keyBetween(p.place('e').key, null) }, { type: 'pageBlock', subPage: 'page-2' })
  const e = open(p.writer)
  const shown = shape(e.editor.document)
  for (const name of ['a', 'd', 'e']) {
    e.cursor(p.block(name), 1)
    e.press('Delete')

    expect(shape(e.editor.document)).toEqual(shown)
    expect(e.made()).toEqual([])
  }
})

test('Delete in an empty code block keeps it when blocks are nested in it, and removes it when none are', () => {
  const p = page('a', 'b')
  const alone = p.writer.insert(p.char('a', 0), { parent: null, key: keyBetween(p.place('a').key, p.place('b').key) }, { type: 'code' })
  const holding = p.writer.insert(alone.id, { parent: null, key: keyBetween(alone.place.key, p.place('b').key) }, { type: 'code' })
  p.writer.move(p.block('b'), { parent: holding.id, key: 'a0' })
  const e = open(p.writer)
  const shown = shape(e.editor.document)
  e.cursor(holding.id, 0)
  e.press('Delete')

  expect(shape(e.editor.document)).toEqual(shown)
  expect(e.made()).toEqual([])
  e.cursor(alone.id, 0)
  e.press('Delete')
  // As any empty block that Delete removes, it joins the block before it
  expect(e.made()).toMatchObject([{ type: 'joinBlock', block: alone.id }])
  expect(e.editor.document.map((block) => block.type)).toEqual(['paragraph', 'codeBlock'])
})

test('Delete over a selection from an empty code block into a block nested in it deletes only the selection', () => {
  const p = page('a', 'child')
  const code = p.writer.insert(p.char('a', 0), { parent: null, key: keyBetween(p.place('a').key, p.place('child').key) }, { type: 'code' })
  p.writer.move(p.block('child'), { parent: code.id, key: 'a0' })
  const e = open(p.writer)
  e.select(code.id, 0, p.block('child'), 2)
  e.press('Delete')

  expect(e.made()).toMatchObject([{ type: 'joinBlock', block: p.block('child') }, { type: 'deleteText' }])
  expect(texts(e.replica.blocks())).toEqual(['a', 'ild'])
})

test('a selection across blocks deleted with Backspace joins the block it ends in also when the text looks the same', () => {
  const p = page('aaaa', 'aa')
  const e = open(p.writer)
  e.select(p.block('aaaa'), 2, p.block('aa'), 0)
  e.press('Backspace')

  expect(e.made()).toMatchObject([
    { type: 'joinBlock', block: p.block('aa') },
    { type: 'deleteText', ranges: [{ ...p.char('aaaa', 2), length: 2 }] },
  ])
  expect(texts(e.replica.blocks())).toEqual(['aaaa'])
})

test('a block moved down between two siblings with the same key is the one moved, after one of them takes a key of its own', () => {
  const p = page('p', 'Hello world')
  const e = open(p.writer)
  e.cursor(p.block('Hello world'), 6)
  e.press('Enter')
  const [divided] = e.made() as [InsertBlock]
  e.cursor(p.block('p'), 0)
  e.editor.moveBlocksDown()

  expect(e.made()).toMatchObject([
    { type: 'moveBlock', block: divided.id },
    { type: 'moveBlock', block: p.block('p') },
  ])
  expect(texts(e.replica.blocks())).toEqual(['Hello ', 'p', 'world'])
})

test('a block inserted after a page block moved away from the text before its marker keeps the characters of that text', () => {
  const p = page('other', 'abc')
  const w = p.writer
  const subPage = w.insert(p.char('abc', 2), { parent: null, key: keyBetween(p.place('abc').key, null) }, { type: 'pageBlock', subPage: 'page-2' })
  const bang = w.type(subPage.id, '!')
  w.move(subPage.id, { parent: null, key: keyBetween(p.place('other').key, p.place('abc').key) })
  const e = open(w)
  expect(texts(e.replica.blocks())).toEqual(['other', '', 'abc!'])
  const at = e.replica.positionAfter(bang.id)
  e.editor.insertBlocks([{ type: 'paragraph', content: 'x' }], idKey(subPage.id), 'after')

  expect(e.made()).toMatchObject([{ type: 'insertBlock', at }, { type: 'insertText', text: 'x' }])
  expect(texts(e.replica.blocks())).toEqual(['other', '', 'x', 'abc!'])
})

test('typing at the end of a text that ends with a joined text goes where a block joined to it goes, after the join point', () => {
  const typed = page('ab', 'cd')
  const typedJoin = typed.writer.join(typed.block('cd'), typed.char('ab', 1))
  const e = open(typed.writer)
  const end = e.replica.positionAfter(typedJoin.id)
  e.cursor(typed.block('ab'), 4)
  e.type('X')
  expect(e.made()).toMatchObject([{ type: 'insertText', text: 'X', at: end }])

  const joined = page('ab', 'cd', 'ef')
  const join = joined.writer.join(joined.block('cd'), joined.char('ab', 1))
  const f = open(joined.writer)
  const at = f.replica.positionAfter(join.id)
  f.cursor(joined.block('ef'), 0)
  f.press('Backspace')
  expect(f.made()).toMatchObject([{ type: 'joinBlock', block: joined.block('ef'), at }])
})

test('a line separator typed in the editor goes into the page as a line feed, which the protocol takes', () => {
  const p = page('ab')
  const e = open(p.writer)
  e.cursor(p.block('ab'), 1)
  e.type('\u2028')
  const [typed] = e.sent() as [InsertText]

  expect(typed.text).toBe('\n')
  expect(() => encodeOperation(typed)).not.toThrow()
  expect(e.adapter.edit(e.editor.document, cursorOf(e.editor))).toEqual([])
})

test('a block inserted after a page block takes none of the characters of the deleted block they belong to', () => {
  const p = page('red')
  const w = p.writer
  const subPage = w.insert(p.char('red', 2), { parent: null, key: keyBetween(p.place('red').key, null) }, { type: 'pageBlock', subPage: 'page-2' })
  const bang = w.type(subPage.id, '!')
  w.delete(p.block('red'))
  const e = open(w)
  const at = e.replica.positionAfter(bang.id)
  e.editor.insertBlocks([{ type: 'paragraph', content: 'x' }], idKey(subPage.id), 'after')

  expect(e.made()).toMatchObject([{ type: 'insertBlock', at }, { type: 'insertText', text: 'x' }])
  expect(texts(e.replica.blocks())).toEqual(['', 'x'])
})

test('blocks selected and moved down together are the ones moved, rather than the block they went past', () => {
  const p = page('A', 'B', 'C', 'D')
  const e = open(p.writer)
  e.select(p.block('A'), 0, p.block('B'), 1)
  e.editor.moveBlocksDown()

  expect(e.made()).toMatchObject([
    { type: 'moveBlock', block: p.block('A') },
    { type: 'moveBlock', block: p.block('B') },
  ])
  expect(texts(e.replica.blocks())).toEqual(['C', 'A', 'B', 'D'])
})

test('Backspace at the start of a block after an empty one joins it to that empty block, which BlockNote removed', () => {
  const p = page('', 'def')
  const w = p.writer
  const e = open(w)
  const at = e.replica.positionAfter(p.block(''))
  e.cursor(p.block('def'), 0)
  e.press('Backspace')

  expect(e.made()).toMatchObject([{ type: 'joinBlock', block: p.block('def'), at }])
  expect(e.replica.blocks().map((block) => block.block)).toEqual([p.block('')])
  // Typed in the empty block by replica 3, which had not seen the join
  w.type(p.block(''), 'X')
  expect(e.replica.blocks()[0]?.text.map((span) => span.text).join('')).toHaveLength(4)
})

test('removing the last block deletes it, and the empty paragraph BlockNote puts in its place is not in the page', () => {
  const p = page('abc')
  const e = open(p.writer)
  e.editor.removeBlocks([idKey(p.block('abc'))])

  expect(e.sent()).toMatchObject([{ type: 'deleteBlock', block: p.block('abc') }])
  expect(e.replica.blocks()).toEqual([])
  expect(e.adapter.edit(e.editor.document, cursorOf(e.editor))).toEqual([])
})

test('text someone else types at the cursor shows on its right, and the cursor stays, so the two do not mix their letters', () => {
  const p = page('Hello')
  const e = open(p.writer, true)
  e.cursor(p.block('Hello'), 2)
  const typed = p.writer.type(p.char('Hello', 1), 'XY')
  e.receive()
  expect(texts(e.editor.document)).toEqual(['HeXYllo'])
  expect(cursorOf(e.editor)).toEqual({ block: idKey(p.block('Hello')), offset: 2 })

  p.writer.type({ ...typed.id, counter: typed.id.counter + 1 }, 'Z')
  e.receive()
  e.type('ab')
  e.made()

  expect(texts(e.editor.document)).toEqual(['HeabXYZllo'])
  expect(texts(p.writer.replica.blocks())).toEqual(['HeabXYZllo'])
})

test('the cursor stays on its character when someone else moves, divides or joins its block, and goes to the join point from its start', () => {
  const p = page('A', 'Hello', 'B')
  const w = p.writer
  const e = open(w, true)
  e.cursor(p.block('Hello'), 3)
  w.move(p.block('Hello'), { parent: null, key: keyBetween(p.place('B').key, null) })
  e.receive()
  expect(texts(e.editor.document)).toEqual(['A', 'B', 'Hello'])
  expect(cursorOf(e.editor)).toEqual({ block: idKey(p.block('Hello')), offset: 3 })

  const divided = w.insert(p.char('Hello', 1), w.replica.place(p.block('Hello')) as TreePlace)
  e.receive()
  expect(texts(e.editor.document)).toEqual(['A', 'B', 'He', 'llo'])
  expect(cursorOf(e.editor)).toEqual({ block: idKey(divided.id), offset: 1 })

  w.join(divided.id, p.char('A', 0))
  e.receive()
  expect(texts(e.editor.document)).toEqual(['Allo', 'B', 'He'])
  expect(cursorOf(e.editor)).toEqual({ block: idKey(p.block('A')), offset: 2 })

  e.cursor(p.block('B'), 0)
  w.join(p.block('B'), p.char('A', 0))
  e.receive()
  expect(texts(e.editor.document)).toEqual(['ABllo', 'He'])
  expect(cursorOf(e.editor)).toEqual({ block: idKey(p.block('A')), offset: 1 })
})

test('a cursor whose character someone else deletes goes after the nearest character on its left that still shows', () => {
  const p = page('Hi', 'Hello', 'Bye')
  const e = open(p.writer, true)
  e.cursor(p.block('Hello'), 3)
  p.writer.type(p.char('Hello', 2), 'X')
  p.writer.erase(p.char('Hello', 1), p.char('Hello', 2))
  e.receive()
  expect(texts(e.editor.document)).toEqual(['Hi', 'HXlo', 'Bye'])
  expect(cursorOf(e.editor)).toEqual({ block: idKey(p.block('Hello')), offset: 1 })

  e.cursor(p.block('Hello'), 0)
  p.writer.delete(p.block('Hello'))
  e.receive()
  expect(texts(e.editor.document)).toEqual(['Hi', 'Bye'])
  expect(cursorOf(e.editor)).toEqual({ block: idKey(p.block('Hi')), offset: 2 })
})

test('the edges of a selection take none of the text someone else types right at them', () => {
  const p = page('Hello')
  const e = open(p.writer, true)
  e.cursor(p.block('Hello'), 1, 4)
  p.writer.type(p.char('Hello', 0), 'X')
  p.writer.type(p.char('Hello', 3), 'Y')
  e.receive()

  expect(texts(e.editor.document)).toEqual(['HXellYo'])
  expect(selectionOf(e.editor)).toEqual({ from: { block: idKey(p.block('Hello')), offset: 2 }, to: { block: idKey(p.block('Hello')), offset: 5 } })
})

test('undo takes back the changes of the user and leaves those of others, in the same block too', () => {
  const p = page('Hello', 'world')
  const e = open(p.writer, true)
  e.cursor(p.block('Hello'), 5)
  e.type('!')
  e.made()
  p.writer.type(p.char('world', 4), '?')
  p.writer.type(p.char('Hello', 1), 'Z')
  e.receive()
  expect(texts(e.editor.document)).toEqual(['HeZllo!', 'world?'])

  e.editor.undo()
  expect(texts(e.editor.document)).toEqual(['HeZllo', 'world?'])
  expect(e.made()).toMatchObject([{ type: 'deleteText' }])
  e.editor.undo()
  expect(texts(e.editor.document)).toEqual(['HeZllo', 'world?'])
  expect(texts(p.writer.replica.blocks())).toEqual(['HeZllo', 'world?'])
})

test('blocks someone else inserts, nests, moves, changes, joins or deletes show in the editor as in the replica', () => {
  const p = page('one', 'two', 'three', 'four')
  const w = p.writer
  const e = open(w, true)
  w.move(p.block('two'), { parent: p.block('one'), key: 'a0' })
  w.move(p.block('four'), { parent: p.block('two'), key: 'a0' })
  w.update(p.block('three'), { type: 'heading', level: 2 })
  const child = w.block(p.char('three', 4), { parent: p.block('three'), key: 'a0' }, 'child')
  w.insert({ ...child.text.id, counter: child.text.id.counter + 4 }, { parent: null, key: 'a5' }, { type: 'pageBlock', subPage: 'page-2' })
  e.receive()
  expect(texts(e.editor.document)).toEqual(['one', ['two', ['four']], 'three', ['child'], ''])
  expect(e.editor.document.map((block) => block.id)).toEqual(e.replica.blocks().map((block) => idKey(block.block)))

  w.join(p.block('two'), p.char('one', 2))
  w.move(p.block('one'), { parent: p.block('three'), key: 'a1' })
  w.delete(child.block.id)
  e.receive()
  expect(texts(e.editor.document)).toEqual(['three', ['onetwo', ['four']], ''])
})

test('text someone else types in a block the user made shows in that block, after characters counted as code points and line breaks', () => {
  const p = page('a😀b', 'x\ny')
  const e = open(p.writer, true)
  e.cursor(p.block('x\ny'), 3)
  e.press('Enter')
  e.type('new')
  const [, typed] = e.made() as [InsertBlock, InsertText]
  p.writer.type({ ...typed.id, counter: typed.id.counter + 2 }, '!')
  p.writer.type(p.char('a😀b', 1), 'X')
  p.writer.type(p.char('x\ny', 1), 'Y')
  e.receive()

  expect(texts(e.editor.document)).toEqual(['a😀Xb', 'x\nYy', 'new!'])
})

test('a page emptied by someone else shows an empty paragraph that is not in the page, which the first block inserted replaces', () => {
  const p = page('abc')
  const e = open(p.writer, true)
  p.writer.delete(p.block('abc'))
  e.receive()
  expect(texts(e.editor.document)).toEqual([''])
  expect(e.replica.blocks()).toEqual([])

  p.writer.block(null, { parent: null, key: 'a1' }, 'Hi')
  e.receive()
  expect(texts(e.editor.document)).toEqual(['Hi'])

  const w = new Writer()
  const empty = open(w, true)
  w.block(null, { parent: null, key: 'a0' }, 'Hey')
  empty.receive()
  expect(texts(empty.editor.document)).toEqual(['Hey'])
})

test('a paragraph with a line break that someone else turns into code keeps its line break in the editor', () => {
  const p = page('a\nb')
  const e = open(p.writer, true)
  p.writer.update(p.block('a\nb'), { type: 'code' })
  e.receive()
  expect(texts(e.editor.document)).toEqual(['a\nb'])

  p.writer.update(p.block('a\nb'), { type: 'text' })
  e.receive()
  expect(texts(e.editor.document)).toEqual(['a\nb'])
})

test('a long text that someone else joins to a block shows in the editor', () => {
  const long = 'x'.repeat(150_000)
  const p = page('a', long)
  const e = open(p.writer, true)
  p.writer.join(p.block(long), p.char('a', 0))
  e.receive()

  expect(texts(e.editor.document)).toEqual([`a${long}`])
})

test('a block someone else moves past another is the one moved in the editor, so undo still takes back what the user typed in the other', () => {
  const p = page('alpha', 'beta', 'gamma')
  const e = open(p.writer, true)
  e.cursor(p.block('alpha'), 5)
  e.type('!')
  e.made()
  p.writer.move(p.block('beta'), { parent: null, key: keyBetween(null, p.place('alpha').key) })
  e.receive()
  expect(texts(e.editor.document)).toEqual(['beta', 'alpha!', 'gamma'])

  e.editor.undo()
  expect(texts(e.editor.document)).toEqual(['beta', 'alpha', 'gamma'])
})

test('undo still takes back what the user typed in a block someone else divides, or joins to the block before it', () => {
  const p = page('Hello', 'world')
  const e = open(p.writer, true)
  e.cursor(p.block('Hello'), 5)
  e.type('!')
  e.made()
  const divided = p.writer.insert(p.char('Hello', 1), p.place('Hello'))
  e.receive()
  expect(texts(e.editor.document)).toEqual(['He', 'llo!', 'world'])
  expect(e.editor.document[1]?.id).toBe(idKey(divided.id))
  e.editor.undo()
  expect(texts(e.editor.document)).toEqual(['He', 'llo', 'world'])
  e.made()

  e.cursor(p.block('world'), 5)
  e.type('?')
  e.made()
  p.writer.join(p.block('world'), p.char('Hello', 4))
  e.receive()
  expect(texts(e.editor.document)).toEqual(['He', 'lloworld?'])
  e.editor.undo()
  expect(texts(e.editor.document)).toEqual(['He', 'lloworld'])
})

test('a selection from the end of a block takes none of the text someone else types at that end', () => {
  const p = page('alpha', 'beta')
  const e = open(p.writer, true)
  e.select(p.block('alpha'), 5, p.block('beta'), 2)
  p.writer.type(p.char('alpha', 4), 'X')
  e.receive()

  expect(selectionOf(e.editor)).toEqual({ from: { block: idKey(p.block('alpha')), offset: 6 }, to: { block: idKey(p.block('beta')), offset: 2 } })
})

test('a style the user turned on at the cursor stays on when someone else edits the page', () => {
  const p = page('Hello', 'world')
  const e = open(p.writer, true)
  e.cursor(p.block('world'), 5)
  e.editor.toggleStyles({ bold: true })
  p.writer.type(p.char('Hello', 4), '!')
  e.receive()

  expect(e.editor.getActiveStyles()).toMatchObject({ bold: true })
})

test('a cursor whose character someone else deletes goes right after the nearest character on its left that the editor showed, also across a join point', () => {
  const p = page('alpha', 'B')
  const e = open(p.writer, true)
  const joined = p.writer.join(p.block('B'), p.char('alpha', 4))
  const x = p.writer.type(joined.id, 'x')
  e.receive()
  expect(texts(e.editor.document)).toEqual(['alphaBx'])
  e.cursor(p.block('alpha'), 7)
  p.writer.erase(x.id)
  e.receive()

  expect(selectionOf(e.editor)).toEqual({ from: { block: idKey(p.block('alpha')), offset: 6 }, to: { block: idKey(p.block('alpha')), offset: 6 } })
})

test('a selection whose first characters someone else deletes starts at the first one left, and keeps its end', () => {
  const p = page('ab', 'cd')
  const e = open(p.writer, true)
  e.select(p.block('ab'), 0, p.block('cd'), 1)
  p.writer.delete(p.block('ab'))
  p.writer.type(p.char('cd', 0), 'X')
  e.receive()

  expect(texts(e.editor.document)).toEqual(['cXd'])
  expect(selectionOf(e.editor)).toEqual({ from: { block: idKey(p.block('cd')), offset: 0 }, to: { block: idKey(p.block('cd')), offset: 1 } })
})

test('undo still takes back what the user typed in a paragraph with a line break that someone else turns into code', () => {
  const p = page('a\nb')
  const e = open(p.writer, true)
  e.cursor(p.block('a\nb'), 3)
  e.type('!')
  e.made()
  p.writer.update(p.block('a\nb'), { type: 'code' })
  e.receive()
  expect(texts(e.editor.document)).toEqual(['a\nb!'])

  e.editor.undo()
  expect(texts(e.editor.document)).toEqual(['a\nb'])
})

test('undo of what the user typed where someone else then divides the block keeps the division, and the text after it', () => {
  const p = page('abcdef')
  const e = open(p.writer, true)
  e.cursor(p.block('abcdef'), 3)
  e.type('WXYZ')
  const [typed] = e.made() as [InsertText]
  const divided = p.writer.insert({ replica: typed.id.replica, counter: typed.id.counter + 1 }, p.place('abcdef'))
  e.receive()
  expect(texts(e.editor.document)).toEqual(['abcWX', 'YZdef'])

  e.editor.undo()
  expect(texts(e.editor.document)).toEqual(['abc', 'YZdef'])
  expect(e.editor.document.map((block) => block.id)).toEqual([idKey(p.block('abcdef')), idKey(divided.id)])
  expect(e.made().map((operation) => operation.type)).toEqual(['deleteText'])
})

test('a selection from the end of a block keeps what it selected when someone else joins the next block to it', () => {
  const p = page('alpha', 'beta')
  const e = open(p.writer, true)
  e.select(p.block('alpha'), 5, p.block('beta'), 2)
  p.writer.join(p.block('beta'), p.char('alpha', 4))
  e.receive()

  expect(texts(e.editor.document)).toEqual(['alphabeta'])
  expect(selectionOf(e.editor)).toEqual({ from: { block: idKey(p.block('alpha')), offset: 5 }, to: { block: idKey(p.block('alpha')), offset: 7 } })
})

test('operations Editing refuses go back out of the replica and the editor, outside the undo history, and the cursor stays on a character still shown', () => {
  const p = page('Hello', 'world')
  const e = open(p.writer, true)
  e.cursor(p.block('Hello'), 5)
  e.type('!')
  e.type('?')
  e.cursor(p.block('Hello'), 2)
  e.press('Enter')
  const refused = e.made()
  expect(texts(e.editor.document)).toEqual(['He', 'llo!?', 'world'])
  e.cursor(p.block('world'), 3)

  e.adapter.withdraw(e.editor, refused)

  expect(texts(e.editor.document)).toEqual(['Hello', 'world'])
  expect(texts(e.replica.blocks())).toEqual(['Hello', 'world'])
  expect(cursorOf(e.editor)).toEqual({ block: idKey(p.block('world')), offset: 3 })
  expect(e.made()).toEqual([])
  e.editor.undo()
  expect(texts(e.editor.document)).toEqual(['Hello', 'world'])
  expect(e.made()).toEqual([])
})

test('undo after a refused replacement changes nothing: the steps Editing refused leave the undo history', () => {
  const p = page('Hello')
  const e = open(p.writer, true)
  e.select(p.block('Hello'), 1, p.block('Hello'), 4)
  e.type('X')
  const refused = e.made()
  expect(texts(e.editor.document)).toEqual(['HXo'])

  e.adapter.withdraw(e.editor, refused)
  expect(texts(e.editor.document)).toEqual(['Hello'])
  e.editor.undo()

  expect(texts(e.editor.document)).toEqual(['Hello'])
  expect(texts(e.replica.blocks())).toEqual(['Hello'])
  expect(e.made()).toEqual([])
})

test('styles Editing refuses go back out of the replica and the editor, outside the undo history', () => {
  const p = page('Hello', 'world')
  p.writer.style('link', p.char('world', 0), p.char('world', 4), 'https://example.com')
  const e = open(p.writer, true)
  e.cursor(p.block('Hello'), 1, 4)
  e.press('Mod-b')
  e.cursor(p.block('world'), 1)
  e.editor.deleteLink()
  const refused = e.made()
  expect(refused).toMatchObject([
    { type: 'setMark', mark: 'bold', applied: true },
    { type: 'setMark', mark: 'link', applied: false },
  ])
  expect(styled(e.editor.document)).toEqual([[['H', {}], ['ell', { bold: true }], ['o', {}]], [['world', {}]]])

  e.adapter.withdraw(e.editor, refused)

  expect(styled(e.editor.document)).toEqual([[['Hello', {}]], [['world', { link: 'https://example.com' }]]])
  expect(styled(e.replica.blocks())).toEqual([[['Hello', {}]], [['world', { link: 'https://example.com' }]]])
  expect(e.made()).toEqual([])
  e.editor.undo()
  expect(styled(e.editor.document)).toEqual([[['Hello', {}]], [['world', { link: 'https://example.com' }]]])
  expect(e.made()).toEqual([])
})

test('putting a style or a link on a run of text and taking it off again sets marks with the edges of the style', () => {
  const p = page('Hello')
  const e = open(p.writer)
  const shortcuts: [Mark, string][] = [
    ['bold', 'Mod-b'],
    ['italic', 'Mod-i'],
    ['strikethrough', 'Mod-Shift-s'],
    ['code', 'Mod-e'],
  ]
  const start = { element: p.char('Hello', 1), side: 'before' }
  const edges = (mark: Mark) => ({ start, end: GROWING_MARKS.includes(mark) ? { element: p.char('Hello', 3), side: 'before' } : { element: p.char('Hello', 2), side: 'after' } })
  for (const [mark, shortcut] of shortcuts) {
    e.cursor(p.block('Hello'), 1, 3)
    e.press(shortcut)
    e.press(shortcut)

    expect(e.made()).toEqual([
      { type: 'setMark', version, id: expect.anything(), mark, applied: true, ...edges(mark) },
      { type: 'setMark', version, id: expect.anything(), mark, applied: false, ...edges(mark) },
    ])
  }

  e.cursor(p.block('Hello'), 1, 3)
  e.editor.createLink('https://example.com')
  e.editor.createLink('https://example.org')
  e.editor.deleteLink()
  expect(e.made()).toEqual([
    { type: 'setMark', version, id: expect.anything(), mark: 'link', applied: true, url: 'https://example.com', ...edges('link') },
    { type: 'setMark', version, id: expect.anything(), mark: 'link', applied: true, url: 'https://example.org', ...edges('link') },
    { type: 'setMark', version, id: expect.anything(), mark: 'link', applied: false, ...edges('link') },
  ])
})

test('typing right after a bold word makes no style operation, typing with bold turned on or off where the replica disagrees makes one', () => {
  const p = page('Hello world')
  const e = open(p.writer)
  e.cursor(p.block('Hello world'), 0, 5)
  e.press('Mod-b')
  e.made()

  e.cursor(p.block('Hello world'), 5)
  e.input('!')
  expect(e.made()).toMatchObject([{ type: 'insertText', text: '!' }])

  e.cursor(p.block('Hello world'), 12)
  e.editor.toggleStyles({ bold: true })
  e.input('?')
  const [typed, bold] = e.made() as [InsertText, SetMark]
  expect(bold).toMatchObject({ type: 'setMark', mark: 'bold', applied: true, start: { element: typed.id, side: 'before' } })

  e.cursor(p.block('Hello world'), 6)
  e.editor.toggleStyles({ bold: true })
  e.input('.')
  const [plain, unbold] = e.made() as [InsertText, SetMark]
  expect(unbold).toMatchObject({ type: 'setMark', mark: 'bold', applied: false, start: { element: plain.id, side: 'before' } })
  expect(styled(e.replica.blocks())).toEqual([[['Hello!', { bold: true }], ['. world', {}], ['?', { bold: true }]]])
})

test('typing right after inline code or a link gives text without a style, in the editor and in the replica', () => {
  const p = page('Hello world')
  const e = open(p.writer)
  e.cursor(p.block('Hello world'), 0, 5)
  e.press('Mod-e')
  e.cursor(p.block('Hello world'), 6, 11)
  e.editor.createLink('https://example.com')
  e.made()

  e.cursor(p.block('Hello world'), 5)
  e.input('!')
  e.cursor(p.block('Hello world'), 12)
  e.input('?')

  expect(e.made().map((operation) => operation.type)).toEqual(['insertText', 'insertText'])
  expect(styled(e.editor.document)).toEqual([[['Hello', { code: true }], ['! ', {}], ['world', { link: 'https://example.com' }], ['?', {}]]])
})

test('a link to a URL the protocol refuses does not stay in the editor, so no operation carries it', () => {
  const p = page('Hello')
  const e = open(p.writer)
  e.cursor(p.block('Hello'), 0, 5)
  e.editor.createLink('mailto:someone@example.com')

  expect(e.made()).toEqual([])
  expect(styled(e.editor.document)).toEqual([[['Hello', {}]]])
})

test('a style someone else sets shows in the editor on its characters, those the user typed inside it meanwhile too, and undo leaves it', () => {
  const p = page('Hello', 'world')
  const e = open(p.writer, true)
  e.cursor(p.block('Hello'), 2)
  e.input('X')
  e.made()
  p.writer.style('bold', p.char('Hello', 1), p.char('Hello', 3))
  p.writer.style('link', p.char('world', 0), p.char('world', 4), 'https://example.com')
  p.writer.style('link', p.char('world', 1), p.char('world', 2), 'https://example.org')
  e.receive()
  expect(styled(e.editor.document)).toEqual([
    [['H', {}], ['eXll', { bold: true }], ['o', {}]],
    [['w', { link: 'https://example.com' }], ['or', { link: 'https://example.org' }], ['ld', { link: 'https://example.com' }]],
  ])

  e.editor.undo()
  expect(styled(e.editor.document)).toEqual([[['H', {}], ['ell', { bold: true }], ['o', {}]], expect.anything()])
  expect(e.made()).toMatchObject([{ type: 'deleteText' }])

  p.writer.style('bold', p.char('Hello', 2), p.char('Hello', 2), null)
  p.writer.style('link', p.char('world', 0), p.char('world', 4), null)
  e.receive()
  expect(styled(e.editor.document)).toEqual([[['H', {}], ['e', { bold: true }], ['l', {}], ['l', { bold: true }], ['o', {}]], [['world', {}]]])
})

test('a link someone else removes from text across a line break leaves no link in the editor, on the line break neither', () => {
  const p = page('ab\ncd')
  const e = open(p.writer, true)
  e.cursor(p.block('ab\ncd'), 0, 5)
  e.editor.createLink('https://example.com')
  e.made()
  p.writer.style('link', p.char('ab\ncd', 0), p.char('ab\ncd', 4), null)
  e.receive()

  expect(styled(e.editor.document)).toEqual([[['ab\ncd', {}]]])
  expect(e.editor.domElement?.querySelector('a')).toBeNull()
})

test('a link across a line break stays one link in the editor when someone else changes nothing of it', () => {
  const p = page('ab\ncd', 'other')
  const e = open(p.writer, true)
  e.cursor(p.block('ab\ncd'), 0, 5)
  e.editor.createLink('https://example.com')
  e.made()
  p.writer.type(p.char('other', 4), '!')
  e.receive()
  e.cursor(p.block('ab\ncd'), 1)
  e.editor.deleteLink()

  expect(styled(e.editor.document)).toEqual([[['ab\ncd', {}]], [['other!', {}]]])
  expect(e.made()).toMatchObject([{ mark: 'link', applied: false }])
})

test('a style on a selection across a line break is one mark, so what someone else types right after the line break takes it too', () => {
  const p = page('ab\ncd')
  const e = open(p.writer, true)
  e.cursor(p.block('ab\ncd'), 0, 5)
  e.press('Mod-b')
  expect(e.made()).toMatchObject([{ mark: 'bold', applied: true }])
  p.writer.type(p.char('ab\ncd', 2), 'X')
  e.receive()

  expect(styled(e.editor.document)).toEqual([[['ab', { bold: true }], ['\n', {}], ['Xcd', { bold: true }]]])
})

test('a style someone else takes off text across a line break comes off the line break too, so what the user types right after it has no style', () => {
  const p = page('ab\ncd')
  const e = open(p.writer, true)
  e.cursor(p.block('ab\ncd'), 0, 5)
  e.press('Mod-b')
  e.made()
  p.writer.style('bold', p.char('ab\ncd', 0), p.char('ab\ncd', 4), null)
  e.receive()
  e.cursor(p.block('ab\ncd'), 3)
  e.input('X')

  expect(e.made()).toMatchObject([{ type: 'insertText' }])
  expect(styled(e.editor.document)).toEqual([[['ab\nXcd', {}]]])
})

test('a link across a line break is one link in an editor opened on the page', () => {
  const p = page('ab\ncd')
  p.writer.style('link', p.char('ab\ncd', 0), p.char('ab\ncd', 4), 'https://example.com')
  const e = open(p.writer)
  e.cursor(p.block('ab\ncd'), 1)
  e.editor.deleteLink()

  expect(styled(e.editor.document)).toEqual([[['ab\ncd', {}]]])
  expect(e.made()).toMatchObject([{ mark: 'link', applied: false }])
})

test('inline code put on bold text takes the bold off in the replica too, so what someone else types right after it has no style', () => {
  const p = page('Hello world')
  const e = open(p.writer, true)
  e.cursor(p.block('Hello world'), 0, 5)
  e.press('Mod-b')
  e.press('Mod-e')
  expect(e.made()).toMatchObject([
    { mark: 'bold', applied: true },
    { mark: 'bold', applied: false },
    { mark: 'code', applied: true },
  ])
  p.writer.type(p.char('Hello world', 4), '!')
  e.receive()

  expect(styled(e.editor.document)).toEqual([[['Hello', { code: true }], ['! world', {}]]])
})

test('text someone else types inside a bold run, and a block they insert with styles, show with those styles in the editor', () => {
  const p = page('Hello', 'end')
  p.writer.style('bold', p.char('Hello', 0), p.char('Hello', 4))
  const e = open(p.writer, true)
  expect(styled(e.editor.document)).toEqual([[['Hello', { bold: true }]], [['end', {}]]])

  p.writer.type(p.char('Hello', 2), 'XY')
  const added = p.writer.block(p.char('end', 2), { parent: null, key: keyBetween(p.place('end').key, null) }, 'new')
  p.writer.style('italic', added.text.id, { ...added.text.id, counter: added.text.id.counter + 1 })
  e.receive()

  expect(styled(e.editor.document)).toEqual([[['HelXYlo', { bold: true }]], [['end', {}]], [['ne', { italic: true }], ['w', {}]]])
})

test('inline code and bold that someone else sets on the same text at the same time show as inline code, and make no operation', () => {
  const p = page('Hello')
  const e = open(p.writer, true)
  p.writer.style('code', p.char('Hello', 0), p.char('Hello', 4))
  p.writer.style('bold', p.char('Hello', 0), p.char('Hello', 4))
  e.receive()

  expect(styled(e.editor.document)).toEqual([[['Hello', { code: true }]]])
  expect(e.replica.blocks()[0]?.text).toEqual([{ text: 'Hello', styles: { bold: true, code: true } }])
})

test('a style on a selection across a join point, after the joined block moved, covers the selection and leaves the text between its runs in the sequence', () => {
  // Forward: the text joined to the selected one comes after it in the sequence; backward: before it
  for (const backward of [false, true]) {
    const p = page('ab', 'cd', 'ef')
    const [host, joined] = backward ? ['ef', 'ab'] : ['ab', 'ef']
    p.writer.move(p.block(joined), { parent: null, key: keyBetween(p.place(host).key, backward ? null : p.place('cd').key) })
    p.writer.join(p.block(joined), p.char(host, 1))
    const e = open(p.writer)
    e.cursor(p.block(host), 1, 3)
    e.press('Mod-b')

    expect(e.made()).toMatchObject([
      { type: 'setMark', mark: 'bold', applied: true, start: { element: p.char(host, 1) } },
      { type: 'setMark', mark: 'bold', applied: true, start: { element: p.char(joined, 0) } },
    ])
    const joinedText = [[host[0], {}], [`${host[1]}${joined[0]}`, { bold: true }], [joined[1], {}]]
    expect(styled(e.replica.blocks())).toEqual(backward ? [[['cd', {}]], joinedText] : [joinedText, [['cd', {}]]])
  }
})

test('a paste of several blocks in a block divides it at the cursor, so the text after it keeps its characters and what someone else types in it', () => {
  const p = page('Hello world')
  const w = p.writer
  const e = open(w, true)
  w.type(p.char('Hello world', 7), 'X')
  e.cursor(p.block('Hello world'), 6)
  e.paste({ 'text/plain': 'A\n\nB' })

  expect(e.made()).not.toContainEqual(expect.objectContaining({ type: 'deleteText' }))
  e.receive()
  expect(texts(e.replica.blocks())).toEqual(['Hello A', 'BwoXrld'])
  expect(texts(w.replica.blocks())).toEqual(texts(e.replica.blocks()))
})

test('a paste of several blocks over a selection in a block deletes only the selection, and the blocks between go between the two parts', () => {
  const p = page('Hello world')
  const e = open(p.writer)
  e.cursor(p.block('Hello world'), 3, 7)
  e.paste({ 'text/html': '<p>A</p><p>M</p><p>B</p>' })

  const deleted = e.made().flatMap((operation) => (operation.type === 'deleteText' ? operation.ranges : []))
  expect(deleted).toEqual([{ ...p.char('Hello world', 3), length: 4 }])
  expect(texts(e.replica.blocks())).toEqual(['HelA', 'M', 'Borld'])
})

test('a paste of several blocks over a selection across blocks keeps the block where it ended, with the rest of its text', () => {
  const p = page('Hello', 'world')
  const w = p.writer
  const e = open(w, true)
  w.type(p.char('world', 2), 'X')
  e.select(p.block('Hello'), 2, p.block('world'), 2)
  e.paste({ 'text/html': '<p>A</p><p>B</p>' })

  e.made()
  e.receive()
  expect(texts(e.replica.blocks())).toEqual(['HeA', 'BrXld'])
  expect(e.replica.blocks()[1]?.block).toEqual(p.block('world'))
  expect(texts(w.replica.blocks())).toEqual(texts(e.replica.blocks()))
})

test('pasted text keeps its styles and links, but not a link to a URL the protocol refuses, and the others get them', () => {
  const p = page('Hello world')
  const w = p.writer
  const e = open(w, true)
  e.cursor(p.block('Hello world'), 6)
  e.paste({ 'text/html': '<p><strong>bold</strong> <a href="https://example.com">web</a> <a href="mailto:someone@example.com">mail</a></p>' })

  e.made()
  expect(styled(w.replica.blocks())).toEqual([[['Hello ', {}], ['bold', { bold: true }], [' ', {}], ['web', { link: 'https://example.com' }], [' mailworld', {}]]])
})

test('pasted characters the protocol refuses show as the replica takes them: a line or paragraph separator as a line break, any other as U+FFFD', () => {
  const p = page('ab', 'cd')
  p.writer.update(p.block('cd'), { type: 'code' })
  const e = open(p.writer)
  e.cursor(p.block('ab'), 1)
  e.editor.pasteText('\u2028x\u0001y\uD800z\u2029')
  e.cursor(p.block('cd'), 1)
  e.editor.pasteText('\u2028')

  e.made()
  expect(texts(e.editor.document)).toEqual(['a\nx\uFFFDy\uFFFDz\nb', 'c\nd'])
})

test('a paste over a selection replaces every character selected, so what it pastes stays when someone deletes one of them meanwhile', () => {
  const cases = [
    { blocks: ['abbbcd'], from: ['abbbcd', 1], to: ['abbbcd', 3], pasted: { 'text/html': '<p>b</p><p>C</p>' }, result: ['ab', 'Cbcd'] },
    { blocks: ['ab', 'bc'], from: ['ab', 1], to: ['bc', 1], pasted: { 'text/html': '<p>bb</p><p>C</p>' }, result: ['abb', 'Cc'] },
    { blocks: ['abbbcd'], from: ['abbbcd', 1], to: ['abbbcd', 3], pasted: { 'text/plain': 'b' }, result: ['abbcd'] },
  ] as const
  for (const { blocks, from, to, pasted, result } of cases) {
    const p = page(...blocks)
    const w = p.writer
    const e = open(w, true)
    w.erase(p.char(from[0], from[1]))
    e.select(p.block(from[0]), from[1], p.block(to[0]), to[1])
    e.paste(pasted)

    e.made()
    e.receive()
    expect(texts(e.replica.blocks())).toEqual(result)
    expect(texts(w.replica.blocks())).toEqual(result)
  }
})

// A paste of a million bytes takes seconds in jsdom, more than the timeout of a test
test('a paste whose insertion Editing would not read in one Submit edit goes in several, each right after the last character of the one before', () => {
  const p = page('ab')
  const w = p.writer
  const e = open(w, true)
  // Four bytes each, so few characters pass the limit
  const long = '\u{1F600}'.repeat(MAX_MESSAGE_BYTES / 4)
  e.cursor(p.block('ab'), 1)
  e.editor.pasteText(long)

  const made = e.made() as InsertText[]
  expect(made.length).toBeGreaterThan(1)
  made.forEach((operation, index) => {
    expect(new TextEncoder().encode(encodeClientMessage({ type: 'submitEdit', operation })).length).toBeLessThanOrEqual(MAX_MESSAGE_BYTES)
    const previous = made[index - 1]
    if (previous !== undefined) {
      expect(operation.id.counter).toBe(previous.id.counter + characterCount(previous.text))
    }
  })
  expect(texts(w.replica.blocks())).toEqual([`a${long}b`])
}, 20_000)

test('the operations of others that come during the composition of an input method wait for its end, however it ends, so it goes on in its text node', async () => {
  for (const by of ['compositionend', 'keydown'] as const) {
    const p = page('Hello world')
    const w = p.writer
    const e = open(w, true)
    e.cursor(p.block('Hello world'), 6)
    const composition = e.compose()
    composition.write('に')
    const shown = vi.fn()
    e.adapter.receive(e.editor, [w.type(p.char('Hello world', 7), 'X')], shown)

    expect(texts(e.editor.document)).toEqual(['Hello にworld'])
    expect(texts(e.replica.blocks())).toEqual(['Hello にworld'])
    composition.write('日本')
    expect(shown).not.toHaveBeenCalled()
    await composition.end(by)
    expect(shown).toHaveBeenCalledOnce()
    expect(e.made()).toMatchObject([
      { type: 'insertText', id: { replica: 2 }, text: 'に' },
      { type: 'deleteText', ranges: [{ replica: 2 }] },
      { type: 'insertText', id: { replica: 2 }, text: '日本' },
    ])
    expect(texts(e.editor.document)).toEqual(['Hello 日本woXrld'])
    expect(texts(w.replica.blocks())).toEqual(texts(e.replica.blocks()))
  }
})

// A paste of a million bytes takes seconds in jsdom, more than the timeout of a test
test('a paste over a selection whose deletion Editing would not read in one Submit edit deletes it in several', () => {
  const p = page('x'.repeat(60_001))
  const w = p.writer
  // Every other character deleted, so the ids of those left make a range each
  w.erase(...Array.from({ length: 30_000 }, (_, index) => p.char('x'.repeat(60_001), 2 * index + 1)))
  const e = open(w, true)
  e.cursor(p.block('x'.repeat(60_001)), 0, 30_001)
  e.editor.pasteText('y')

  const deleted = e.made().filter((operation) => operation.type === 'deleteText')
  expect(deleted.length).toBeGreaterThan(1)
  for (const operation of deleted) {
    expect(new TextEncoder().encode(encodeClientMessage({ type: 'submitEdit', operation })).length).toBeLessThanOrEqual(MAX_MESSAGE_BYTES)
  }
  expect(texts(w.replica.blocks())).toEqual(['y'])
}, 20_000)

test('text pasted or dropped without the blocks around it takes line feeds for its separators, which hold in any block it goes into', () => {
  const p = page('ab', 'cd')
  p.writer.update(p.block('cd'), { type: 'code' })
  const e = open(p.writer)
  // Dropped into the code block while the cursor is in the paragraph: ProseMirror gives the text alone
  e.cursor(p.block('ab'), 1)
  const view = e.editor._tiptapEditor.view
  let slice = new Slice(Fragment.from(view.state.schema.text('x\u2028y')), 0, 0)
  view.someProp('transformPasted', (transform) => {
    slice = transform(slice, view, false)
  })
  e.cursor(p.block('cd'), 1)
  view.dispatch(view.state.tr.replaceSelection(slice))

  e.made()
  expect(texts(e.editor.document)).toEqual(['ab', 'cx\nyd'])
})

test('a paste of a nested list in a block with nested blocks divides it, and the blocks nested in it stay under a block of their own', () => {
  const cases = [
    ['<ul><li>A<ul><li>B</li></ul></li></ul>', ['Hello A', ['BwoXrld'], '', ['child']]],
    // BlockNote gives the id of the block to both of its parts
    ['<p>A</p><ul><li>B<ul><li>C</li></ul></li></ul>', ['Hello A', 'B', ['CwoXrld'], '', ['child']]],
  ] as const
  for (const [html, result] of cases) {
    const p = page('Hello world', 'child')
    const w = p.writer
    w.move(p.block('child'), { parent: p.block('Hello world'), key: 'a0' })
    const e = open(w, true)
    w.type(p.char('Hello world', 7), 'X')
    e.cursor(p.block('Hello world'), 6)
    e.paste({ 'text/html': html })

    e.made()
    e.receive()
    expect(texts(e.replica.blocks())).toEqual(result)
    expect(texts(w.replica.blocks())).toEqual(texts(e.replica.blocks()))
  }
})

test('plain text pasted with control characters shows each as U+FFFD, before the parser of the editor turns one into a space', () => {
  const p = page('ab')
  const e = open(p.writer)
  e.cursor(p.block('ab'), 1)
  e.paste({ 'text/plain': 'x\u000Cy\u0001z' })

  e.made()
  expect(texts(e.editor.document)).toEqual(['ax\uFFFDy\uFFFDzb'])
})

test('a paste of several blocks over a selection that ends in a block with nested blocks divides that block, which stays for them', () => {
  const p = page('ABC', 'DEF', 'IJKL', 'xyz')
  const w = p.writer
  w.move(p.block('IJKL'), { parent: p.block('DEF'), key: 'a0' })
  w.move(p.block('xyz'), { parent: p.block('IJKL'), key: 'a0' })
  const e = open(w, true)
  w.type(p.char('IJKL', 2), '!')
  e.select(p.block('ABC'), 1, p.block('IJKL'), 1)
  e.paste({ 'text/html': '<p>1</p><p>3</p>' })

  e.made()
  e.receive()
  expect(texts(e.replica.blocks())).toEqual(['A1', '3JK!L', ['', ['xyz']]])
  expect(texts(w.replica.blocks())).toEqual(texts(e.replica.blocks()))
})

test('a styled paste over the same text replaces its characters, so it stays when someone deletes one of them meanwhile', () => {
  const p = page('abc')
  const w = p.writer
  const e = open(w, true)
  w.erase(p.char('abc', 1))
  e.cursor(p.block('abc'), 1, 2)
  e.paste({ 'text/html': '<strong>b</strong>' })

  e.made()
  e.receive()
  expect(texts(w.replica.blocks())).toEqual(['abc'])
  expect(styled(w.replica.blocks())).toEqual(styled(e.replica.blocks()))
})

test('a remote operation the replica cannot apply after a composition is reported to who gave it', async () => {
  const p = page('Hello world')
  const w = p.writer
  const e = open(w, true)
  e.cursor(p.block('Hello world'), 6)
  const composition = e.compose()
  composition.write('に')
  const shown = vi.fn()
  e.adapter.receive(e.editor, [{ type: 'insertText', version, id: { replica: 9, counter: 1 }, at: { parent: { replica: 8, counter: 1 }, side: 'right' }, text: 'x' }], shown)
  await composition.end()

  expect(shown).toHaveBeenCalledWith(expect.any(Error))
})

