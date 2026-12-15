import { getNodeById, inlineContentToNodes, type Block, type BlockNoteEditor, type PartialBlock, type StyledText } from '@blocknote/core'
import {
  characterCount,
  encodeClientMessage,
  idKey,
  insertionKeys,
  MARKS,
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION as version,
  type BlockContent,
  type BlockId,
  type CodeContent,
  type HeadingLevel,
  type Id,
  type IdRange,
  type Mark,
  type Operation,
  type Replica,
  type ReplicaId,
  type ShownBlock,
  type ShownElement,
  type Span,
  type Styles,
  type TreeChild,
  type TreeNode,
  type TreePlace,
} from '@gotion/crdt'
import { TextSelection, type EditorState, type Transaction } from 'prosemirror-state'
import { languages, type schema } from './schema'

type Schema = typeof schema
export type Editor = BlockNoteEditor<Schema['blockSchema'], Schema['inlineContentSchema'], Schema['styleSchema']>
type EditorBlock = Block<Schema['blockSchema'], Schema['inlineContentSchema'], Schema['styleSchema']>
type EditorPartialBlock = PartialBlock<Schema['blockSchema'], Schema['inlineContentSchema'], Schema['styleSchema']>
type EditorStyles = StyledText<Schema['styleSchema']>['styles']

/** The styles of the CRDT that the editor holds as styles of its own, each with its name there; a link is inline content. */
const STYLES = [
  ['bold', 'bold'],
  ['italic', 'italic'],
  ['strikethrough', 'strike'],
  ['code', 'code'],
] as const

/** Where the cursor is: in the text of a block of the editor, after `offset` characters of it, each a Unicode code point. */
export type Cursor = { readonly block: string; readonly offset: number }

/** What is selected in the editor: the text from `from` to `to`, the same place when nothing is. */
export type Selection = { readonly from: Cursor; readonly to: Cursor }

type ResolvedPos = Editor['prosemirrorState']['selection']['$head']

type Character = { readonly id: Id; readonly character: string }

/**
 * Where a cursor is anchored in the CRDT: right before or right after the element `element`, a character, or at the
 * start of the block when it is the block itself; or at the end of the text of the block that shows that element, or
 * at the join point of the block with the key `next` if that block is joined to it.
 */
type Anchor = { readonly element: Id; readonly side: 'before' | 'after' | 'end'; readonly next?: string | undefined }

/** Where an element a cursor can be anchored to shows: in the block with the key `block`, after `offset` characters of its text. */
type Place = { readonly block: string; readonly offset: number; readonly character: boolean }

/** Where each element a cursor can be anchored to shows, by its key, and the length of the text of each block. */
type Places = { readonly at: ReadonlyMap<string, Place>; readonly lengths: ReadonlyMap<string, number> }

/** The content of a block and the text it shows, as the replica gives them. */
type BlockRead = Pick<ShownBlock, 'content' | 'text' | 'elements'>

/** The shown blocks of the replica, from the top down, and each one by the key of its id with its parent. */
type View = {
  readonly roots: readonly ShownBlock[]
  readonly order: readonly ShownBlock[]
  readonly byKey: ReadonlyMap<string, { readonly block: ShownBlock; readonly parent: ShownBlock | null }>
}

/**
 * The adapter between BlockNote and the CRDT. Its outgoing half turns the changes the user makes in the editor into
 * operations, and applies them to the replica of the page before it hands them on; its incoming half applies the
 * operations of the others to the replica, then to the editor.
 *
 * BlockNote reports which blocks changed, not what changed in them. So the adapter compares the editor with the
 * replica, which shows what the editor showed before the change, and makes the operations that bring the replica to
 * show what the editor shows; when they already show the same, as after a remote operation applied to both, it makes
 * none. A block the editor got from the replica has the key of its id as its own id (`editorBlocks`); one the editor
 * made has an id of BlockNote, which the adapter maps to the block it inserts for it.
 */
export class Adapter {
  readonly #replica: Replica
  readonly #number: ReplicaId
  /** The key of the block inserted for each block the editor made, by the id the editor gave it. */
  readonly #made = new Map<string, string>()
  #operations: Operation[] = []
  #view: View | null = null
  /** Whether it is applying remote operations to the editor, whose changes then are no edit of the user. */
  #receiving = false
  /**
   * The remote operations that came while the user composes text with an input method, applied to neither the replica
   * nor the editor yet, and what to call once they show.
   */
  #held: Operation[] = []
  #done: ((error?: unknown) => void)[] = []
  /**
   * During a change, the content and the text of each block read from the replica, by its key, until an operation of
   * the change may have changed them: the page is read once, then only the blocks the operations touch.
   */
  #read: Map<string, BlockRead> | null = null

  /** `number` is the number of the replica in the session of the page. */
  constructor(replica: Replica, number: ReplicaId) {
    this.#replica = replica
    this.#number = number
  }

  /**
   * The operations that bring the replica to show `document`, the blocks of the editor right after a change of the
   * user, already applied to the replica, in the order they were made.
   *
   * @param cursor where the cursor is after the change, which tells apart a run of repeated characters and a division
   *   at the start of a block from the other changes that leave the same text.
   * @param before what was selected before the change, which tells a join from a deletion, and the blocks moved: the
   *   blocks selected move rather than the others, as `moveBlocksUp` and `moveBlocksDown` move them.
   * @param moved the ids of the blocks the editor reports as moved: when moving them or others would keep as many
   *   blocks in place, those are the ones moved.
   * @param pasted whether the change is a paste, which replaces what was selected also with the same text.
   */
  edit(document: readonly EditorBlock[], cursor: Cursor | null, before: Selection | null = null, moved: ReadonlySet<string> = new Set(), pasted = false): Operation[] {
    if (this.#receiving) {
      return []
    }
    this.#operations = []
    this.#view = null
    this.#read = new Map()
    try {
      return this.#edit(document, cursor, before, moved, pasted)
    } finally {
      this.#read = null
    }
  }

  #edit(document: readonly EditorBlock[], cursor: Cursor | null, before: Selection | null, moved: ReadonlySet<string>, pasted: boolean): Operation[] {
    // BlockNote shows an empty page as one empty paragraph of its own, also when the last block was just removed: the
    // page gets that paragraph only once something is written in it
    if (document.length === 1 && blank(document[0] as EditorBlock) && this.#shownOf(document[0]) === undefined) {
      this.#delete(new Set())
      return this.#operations.splice(0)
    }
    const editorText = new Map(flatten(document).map((block) => [block.id, textOf(block)]))
    const replaced = this.#selectedCharacters(before)
    this.#join(document, editorText, cursor, before)
    this.#divideAtSelection(document, editorText, cursor, before)
    const selected = new Set(before === null ? [] : [before.from.block, before.to.block])
    const rank = (id: string) => (selected.has(id) ? 0 : moved.has(id) ? 1 : 2)
    this.#place(document, null, editorText, cursor, rank)
    for (const block of flatten(document)) {
      this.#write(block, cursor, replaced, pasted)
    }
    this.#delete(new Set(flatten(document).map((block) => this.#key(block))))
    for (const block of flatten(document)) {
      this.#style(block)
    }
    const operations = this.#operations
    this.#operations = []
    return operations
  }

  /**
   * Applies `operations`, made by other replicas and delivered in an order that respects what each one builds on, first
   * to the replica and then to `editor`, in one transaction outside the undo history, so that undo takes back only the
   * changes of the user. The editor then shows what the replica shows, with the fewest ProseMirror steps it can within a
   * text, and its changes make no operation.
   *
   * The cursor and the selection follow the characters of the CRDT, not the steps: a cursor stays right after the
   * character on its left, or at the start of its block, which for a joined block is its join point; the start of a
   * selection stays right before its first character, or at the end of the text of its block when it starts there, and
   * its end right after its last one. Text typed right at them then shows outside, and a cursor follows its character
   * when its block is moved, divided or joined. When that character no longer shows, the cursor goes right after the
   * nearest character on its left that the editor showed and still shows, or to the start of its block if that still
   * shows; the start of a selection goes first right before the nearest selected character that still shows.
   *
   * While the user composes text with an input method, the operations wait, applied to neither, and go with the first
   * call after the composition ends, which `track` makes. `done` is called once the editor shows them, or with the
   * error the replica threw applying them, which by default is thrown.
   */
  receive(editor: Editor, operations: readonly Operation[], done: (error?: unknown) => void = rethrow): void {
    this.#held.push(...operations)
    this.#done.push(done)
    // A step in the text an input method is composing would end the composition or make it write its text twice
    if (editor.prosemirrorView?.composing === true) {
      return
    }
    const held = this.#held.splice(0)
    const callbacks = this.#done.splice(0)
    let error: unknown
    try {
      this.#update(editor, () => {
        for (const operation of held) {
          this.#replica.apply(operation)
        }
      })
    } catch (thrown) {
      error = thrown
    }
    for (const callback of callbacks) {
      callback(error)
    }
  }

  /** Whether remote operations wait for the end of a composition. */
  get waiting(): boolean {
    return this.#held.length > 0
  }

  /**
   * Takes `operations` of the user back, as Editing refused them: withdraws them from the replica, together, then brings
   * `editor` to show what the replica shows as `receive` does, outside the undo history and with the cursor anchored to
   * the characters of the CRDT. The counter of the replica does not go back, since a replica never uses a counter twice.
   * The undo history is emptied: undoing a step Editing refused would apply its inverse to a text that no longer holds
   * it, as when a replacement is undone after it was taken back.
   *
   * @throws {Error} as `Replica.withdraw` does, for operations taken back without those that build on them.
   */
  withdraw(editor: Editor, operations: readonly Operation[]): void {
    // ponytail: the accepted edits leave the undo history too; keeping them needs an undo history of our own, which drops the refused steps
    this.#update(editor, () => this.#replica.withdraw(operations), true)
  }

  /** Changes the replica with `change`, then brings `editor` to show what it shows, as `receive` describes, emptying the undo history if `forget`. */
  #update(editor: Editor, change: () => void, forget = false): void {
    this.#view = null
    const before = this.#shown()
    const state = editor.prosemirrorState
    const { selection, storedMarks } = state
    const { empty, anchor, head } = selection
    const selected = selectionOf(editor)
    const from = selected === null ? null : this.#anchor(selected.from, before, !empty)
    const to = selected === null ? null : this.#anchor(selected.to, before, false)
    const order = [...placesOf(before).at.keys()]
    try {
      change()
    } finally {
      // What the replica took shows in the editor even when an operation is refused
      this.#view = null
      this.#receiving = true
      try {
        editor.transact((tr) => {
          tr.setMeta('addToHistory', false)
          if (forget) {
            emptyHistory(state, tr)
          }
          const places = placesOf(this.#shown())
          const ids = this.#show(editor, tr, before, places)
          const start = from === null ? null : locate(from, places, order, to)
          const end = to === null ? null : locate(to, places, order)
          const startId = start === null ? undefined : ids.get(start.block)
          const endId = end === null ? undefined : ids.get(end.block)
          if (start !== null && end !== null && startId !== undefined && endId !== undefined) {
            const [first, last] = [positionIn(tr.doc, startId, start.offset), positionIn(tr.doc, endId, end.offset)]
            tr.setSelection(anchor > head ? TextSelection.create(tr.doc, last, first) : TextSelection.create(tr.doc, first, last))
          }
          // Each step drops the styles the user turned on at the cursor for what they type next
          if (storedMarks !== null && tr.selection.empty && tr.selection.$from.parent.type.allowsMarks(storedMarks)) {
            tr.setStoredMarks(storedMarks)
          }
        })
      } finally {
        this.#receiving = false
      }
    }
  }

  /**
   * Brings `editor`, which shows `before`, to show what the replica shows, which `places` locates: it divides and joins
   * blocks where ProseMirror can, inserts and moves blocks, from the top down, removes those no longer shown, changes the
   * type and the fields of the others, and edits their text.
   *
   * @returns the id of the block of the editor that shows each block, by its key.
   */
  #show(editor: Editor, tr: Transaction, before: View, places: Places): Map<string, string> {
    const after = this.#shown()
    // The blocks of the editor, each with the id of its parent, read again only after a change of its tree
    type Tree = { readonly roots: readonly EditorBlock[]; readonly byId: ReadonlyMap<string, EditorBlock>; readonly parents: ReadonlyMap<string, string | null> }
    let tree: Tree | null = null
    const blocks = (): Tree => {
      if (tree === null) {
        const roots = editor.document
        const byId = new Map<string, EditorBlock>()
        const parents = new Map<string, string | null>()
        const visit = (list: readonly EditorBlock[], parent: string | null): void => {
          for (const block of list) {
            byId.set(block.id, block)
            parents.set(block.id, parent)
            visit(block.children, block.id)
          }
        }
        visit(roots, null)
        tree = { roots, byId, parents }
      }
      return tree
    }
    const childrenOf = (parent: string | null): readonly EditorBlock[] => (parent === null ? blocks().roots : (blocks().byId.get(parent)?.children ?? []))
    const ids = new Map([...blocks().byId.values()].map((block) => [this.#key(block), block.id]))
    const taken = new Set(blocks().byId.keys())
    const fresh = (key: string): string => {
      // The key is the id, unless the editor already has a block with that id, which stands for another block
      const id = taken.has(key) ? crypto.randomUUID() : key
      if (id !== key) {
        this.#made.set(id, key)
      }
      ids.set(key, id)
      taken.add(id)
      return id
    }
    // What the block of the editor for each block shows: the characters and the content of that block
    const showing = new Map(before.order.flatMap((shown) => (ids.has(idKey(shown.block)) ? [[idKey(shown.block), { text: characters(shown.elements), content: shown.content }] as const] : [])))

    // ProseMirror joins a block to the end of the text of the block right before it, when that one has no blocks nested
    // in it, and divides a block whose end a new block takes: the steps of the user in that text then keep their place
    // in the undo history, which a removal followed by an insertion would map to nothing
    for (const block of flatten(blocks().roots)) {
      const key = this.#key(block)
      const at = after.byKey.has(key) ? undefined : places.at.get(key)
      const hostId = at === undefined ? undefined : ids.get(at.block)
      const siblings = childrenOf(blocks().parents.get(block.id) ?? null)
      const previous = siblings[siblings.findIndex((sibling) => sibling.id === block.id) - 1]
      const old = showing.get(key)
      const host = at === undefined ? undefined : showing.get(at.block)
      if (
        at === undefined ||
        old === undefined ||
        host === undefined ||
        previous === undefined ||
        previous.id !== hostId ||
        previous.children.length > 0 ||
        [block.type, previous.type].some((type) => type === 'codeBlock' || type === 'pageBlock') ||
        host.text.some((character) => places.at.get(idKey(character.id))?.block === at.block && (places.at.get(idKey(character.id)) as Place).offset >= at.offset)
      ) {
        continue
      }
      tr.delete(positionIn(tr.doc, previous.id, host.text.length), positionIn(tr.doc, block.id, 0))
      showing.set(at.block, { text: [...host.text, ...old.text], content: host.content })
      showing.delete(key)
      ids.delete(key)
      tree = null
    }
    const owners = new Map<string, { readonly block: string; readonly index: number }>()
    for (const [block, { text }] of showing) {
      text.forEach((character, index) => owners.set(idKey(character.id), { block, index }))
    }
    const divisions = after.order.flatMap((shown) => {
      const key = idKey(shown.block)
      const owner = ids.has(key) ? undefined : characters(shown.elements).map((character) => owners.get(idKey(character.id))).find((found) => found !== undefined)
      return owner === undefined ? [] : [{ key, ...owner }]
    })
    // From the end of each text, so that the places of the divisions before stay where they were
    for (const division of divisions.toSorted((a, b) => b.index - a.index)) {
      const divided = showing.get(division.block)
      const dividedId = ids.get(division.block)
      const now = after.byKey.get(division.block)?.block
      const container = dividedId === undefined ? undefined : getNodeById(dividedId, tr.doc)
      const kept = new Set(now === undefined ? [] : characters(now.elements).map((character) => idKey(character.id)))
      if (divided === undefined || dividedId === undefined || now === undefined || container === undefined || divided.text.slice(division.index).some((character) => kept.has(idKey(character.id)))) {
        continue
      }
      // Undo takes back a whole run the user typed, and across a division it would join the two parts back: a division
      // between two characters of the user is a removal and an insertion, which leave the second part out of the run
      if ([divided.text[division.index - 1], divided.text[division.index]].every((character) => character?.id.replica === this.#number)) {
        continue
      }
      const id = fresh(division.key)
      tr.split(positionIn(tr.doc, dividedId, division.index), 2, [{ type: container.node.type, attrs: { ...container.node.attrs, id } }])
      showing.set(division.block, { text: divided.text.slice(0, division.index), content: divided.content })
      showing.set(division.key, { text: divided.text.slice(division.index), content: divided.content })
      tree = null
    }

    const place = (list: readonly ShownBlock[], parent: string | null): void => {
      const current = childrenOf(parent).map((block) => this.#key(block))
      const stable = longestRun(
        list.flatMap((shown) => {
          const key = idKey(shown.block)
          const at = current.indexOf(key)
          // Keeping one more block in place that no operation moved outweighs keeping any of those that one did
          const still = JSON.stringify(before.byKey.get(key)?.block.place) === JSON.stringify(shown.place)
          return at === -1 ? [] : [{ id: key, at, weight: still ? list.length + 1 : 1 }]
        }),
      )
      for (const [index, shown] of list.entries()) {
        const key = idKey(shown.block)
        if (!stable.has(key)) {
          const id = ids.get(key)
          const existing = id === undefined ? undefined : blocks().byId.get(id)
          let block: EditorPartialBlock
          if (existing === undefined) {
            block = partial(shown, fresh(key))
          } else {
            editor.removeBlocks([existing.id])
            tree = null
            block = existing
          }
          const previous = list[index - 1]
          const first = childrenOf(parent)[0]
          if (previous !== undefined) {
            editor.insertBlocks([block], ids.get(idKey(previous.block)) as string, 'after')
          } else if (first !== undefined) {
            editor.insertBlocks([block], first.id, 'before')
          } else if (parent !== null) {
            editor.updateBlock(parent, { children: [block] })
          }
          tree = null
        }
        place(shown.children, ids.get(key) as string)
      }
    }
    place(after.roots, null)
    const remove = (blocks: readonly EditorBlock[]): void => {
      for (const block of blocks) {
        if (after.byKey.has(this.#key(block))) {
          remove(block.children)
        } else {
          editor.removeBlocks([block.id])
        }
      }
    }
    remove(blocks().roots)
    for (const shown of after.order) {
      const id = ids.get(idKey(shown.block))
      const old = showing.get(idKey(shown.block))
      if (old === undefined || id === undefined) {
        // Inserted with its text
        continue
      }
      const block = JSON.stringify(old.content) === JSON.stringify(shown.content) ? undefined : editor.getBlock(id)
      if (block !== undefined && !shows(shown.content, contentOf(block))) {
        const { type, props } = partial(shown, id)
        const { node, posBeforeNode } = getNodeById(id, tr.doc) ?? {}
        const content = node?.firstChild
        const schema = tr.doc.type.schema
        // A code block holds neither line breaks nor styles, and BlockNote would replace the text of a block that becomes
        // one with its plain text, which drops the line breaks and the steps of the user in it from the undo history: the
        // line breaks become newlines and the styles go first, in steps that keep the text where it is
        if (schema.nodes[type as string]?.spec.code === true && content !== undefined && content !== null && posBeforeNode !== undefined) {
          const start = posBeforeNode + 2
          content.forEach((child, offset) => {
            if (child.type === schema.linebreakReplacement) {
              tr.replaceWith(start + offset, start + offset + 1, schema.text('\n'))
            }
          })
          tr.removeMark(start, start + content.content.size)
        }
        editor.updateBlock(id, { type, props } as EditorPartialBlock)
      }
      retext(tr, id, old.text, characters(shown.elements))
    }
    // The styles last, on the text where it now is: those the replica gives the text it shows, which the operations may
    // have changed, also on characters typed later inside a mark, and those of the text just inserted, without styles
    const byId = new Map(
      after.order.flatMap((shown) => {
        const id = ids.get(idKey(shown.block))
        return id === undefined ? [] : [[id, shown] as const]
      }),
    )
    restyle(tr, byId)
    return ids
  }

  /** The anchor of `cursor`, a cursor in the editor when the replica showed `view`, or of the start of a selection. */
  #anchor(cursor: Cursor, view: View, start: boolean): Anchor | null {
    const shown = view.byKey.get(this.#made.get(cursor.block) ?? cursor.block)?.block
    if (shown === undefined) {
      return null
    }
    const text = characters(shown.elements)
    const offset = Math.min(cursor.offset, text.length)
    if (start && offset < text.length) {
      return { element: (text[offset] as Character).id, side: 'before' }
    }
    // A selection that starts at the end of a block starts at the end of its text, whatever is typed there, or where the
    // block it goes on into is joined to it
    const next = view.order[view.order.indexOf(shown) + 1]
    return { element: offset === 0 ? shown.block : (text[offset - 1] as Character).id, side: start ? 'end' : 'after', next: next === undefined ? undefined : idKey(next.block) }
  }


  /**
   * Joins a block gone from the editor to the block that took its text, as the selection before the change tells: a
   * selection across blocks, deleted or replaced, joins the block it ended in to the one it started in; with nothing
   * selected, Backspace at the start of a block joins it to the block before it in the page, and Delete at the end of
   * a block joins the block after it. A block gone some other way was deleted, and so is a page block, which is never
   * joined. When Enter, or a paste of several blocks, replaced a selection across blocks, the rest of the block it ended
   * in ends a new block that holds the cursor right before it: that new block is the block it ended in, which keeps its
   * text.
   */
  #join(document: readonly EditorBlock[], editorText: ReadonlyMap<string, readonly string[]>, cursor: Cursor | null, before: Selection | null): void {
    if (before === null) {
      return
    }
    const view = this.#shown()
    const blocks = flatten(document)
    const present = new Map(blocks.flatMap((block) => (this.#shownOf(block) === undefined ? [] : [[this.#key(block), block] as const])))
    const textOfShown = (shown: ShownBlock) => characters(shown.elements).map((character) => character.character)
    const byId = (id: string) => view.byKey.get(this.#made.get(id) ?? id)?.block
    const from = byId(before.from.block)
    const to = byId(before.to.block)
    const collapsed = from === to && before.from.offset === before.to.offset
    const previous = from === undefined ? undefined : view.order[view.order.indexOf(from) - 1]
    let host: ShownBlock | undefined
    let joined: ShownBlock | undefined
    let rest: readonly string[] = []
    if (from === undefined || to === undefined) {
      return
    } else if (from !== to) {
      host = from
      joined = to
      rest = textOfShown(to).slice(before.to.offset)
    } else if (collapsed && before.from.offset === 0 && !present.has(idKey(from.block))) {
      host = view.order[view.order.indexOf(from) - 1]
      joined = from
      rest = textOfShown(from)
    } else if (
      collapsed &&
      before.from.offset === 0 &&
      previous !== undefined &&
      !present.has(idKey(previous.block)) &&
      previous.content.type !== 'pageBlock' &&
      from.content.type !== 'pageBlock' &&
      previous.elements.length === 0
    ) {
      // BlockNote removes an empty block before the one where Backspace is pressed at the start, and keeps that one,
      // which then stands for the empty block, the one that took its text. Otherwise an empty block may be where Delete
      // was pressed at the end, which the next case checks
      this.#made.set(before.from.block, idKey(previous.block))
      this.#make((id) => ({ type: 'joinBlock', version, id, block: from.block, at: this.#replica.positionAfter(previous.block) }))
      return
    } else if (collapsed && before.from.offset === textOfShown(from).length) {
      host = from
      joined = view.order[view.order.indexOf(from) + 1]
      rest = joined === undefined ? [] : textOfShown(joined)
    }
    const kept = host === undefined ? undefined : present.get(idKey(host.block))
    if (host === undefined || joined === undefined || kept === undefined || host.content.type === 'pageBlock' || joined.content.type === 'pageBlock') {
      return
    }
    const atCursor = blocks.find((block) => block.id === cursor?.block)
    const endsWithRest = from !== to && atCursor !== undefined && cursor !== null && this.#shownOf(atCursor) === undefined && equal((editorText.get(atCursor.id) ?? []).slice(cursor.offset), rest)
    const left = present.get(idKey(joined.block))
    if (left !== undefined) {
      // BlockNote keeps the block the selection ended in, empty, for the blocks nested in it: the new block that ends
      // with the rest of its text is its second part
      if (endsWithRest && (editorText.get(left.id) ?? []).length === 0) {
        this.#made.set(atCursor.id, idKey(this.#divide(joined, before.to.offset, contentOf(atCursor))))
      }
      return
    }
    if (endsWithRest) {
      this.#made.set(atCursor.id, idKey(joined.block))
      return
    }
    const edited = editorText.get(kept.id) ?? []
    if (rest.length <= edited.length && equal(edited.slice(edited.length - rest.length), rest)) {
      const at = this.#replica.positionAfter(this.#end(host.elements, host.block))
      this.#make((id) => ({ type: 'joinBlock', version, id, block: joined.block, at }))
    }
  }

  /**
   * Divides the block the selection before the change was in, at its end, when the change left the cursor in a new block
   * after it, with only new blocks between, whose text from the cursor on is the rest of that block: Enter, or a paste of
   * several blocks, whose last one ends with that rest and the others go between the two parts. The new block is the
   * second part, so the rest keeps its characters, and what someone else types in it meanwhile stays there.
   */
  #divideAtSelection(document: readonly EditorBlock[], editorText: ReadonlyMap<string, readonly string[]>, cursor: Cursor | null, before: Selection | null): void {
    if (before === null || cursor === null || before.from.block !== before.to.block) {
      return
    }
    const blocks = flatten(document)
    const first = blocks.findIndex((block) => block.id === before.from.block)
    const last = blocks.findIndex((block) => block.id === cursor.block)
    const divided = this.#shownOf(blocks[first])
    if (divided === undefined || divided.content.type === 'pageBlock' || last <= first || blocks.slice(first + 1, last + 1).some((block) => this.#shownOf(block) !== undefined)) {
      return
    }
    const had = characters(divided.elements).map((character) => character.character)
    const kept = editorText.get(before.from.block) ?? []
    const rest = editorText.get(cursor.block) ?? []
    if (equal(kept.slice(0, before.from.offset), had.slice(0, before.from.offset)) && equal(rest.slice(cursor.offset), had.slice(before.to.offset))) {
      this.#made.set(cursor.block, idKey(this.#divide(divided, before.to.offset, contentOf(blocks[last] as EditorBlock))))
    }
  }

  /**
   * Inserts the blocks of `list` that the replica does not show and moves those it shows elsewhere, so that the
   * replica shows them in their order under `parent`, then does the same under each of them. Of the blocks that are
   * already under `parent`, the most it can keep in their order stay where they are, except that it moves those `rank`
   * puts lowest, the blocks selected, rather than any other.
   */
  #place(
    list: readonly EditorBlock[],
    parent: BlockId | null,
    editorText: ReadonlyMap<string, readonly string[]>,
    cursor: Cursor | null,
    rank: (id: string) => number,
  ): void {
    const view = this.#shown()
    const current = (parent === null ? view.roots : (view.byKey.get(idKey(parent))?.block.children ?? [])).map((shown) => idKey(shown.block))
    const entries = list.flatMap((block) => {
      const at = current.indexOf(this.#key(block))
      // Keeping one more block in place that was not selected outweighs keeping any of those that were, and keeping one
      // more that the editor does not report as moved outweighs keeping any of those it does
      const unit = list.length + 1
      const weight = [1, unit * unit, unit * unit + unit][rank(block.id)] as number
      return at === -1 || this.#shownOf(block) === undefined ? [] : [{ id: block.id, at, weight }]
    })
    const stable = longestRun(entries)
    for (const [index, block] of list.entries()) {
      const previous = this.#shownOf(list[index - 1])
      const shown = this.#shownOf(block)
      if (shown === undefined) {
        this.#insert(block, list[index - 1], list[index + 1], parent, editorText, cursor, stable)
      } else if (!stable.has(block.id)) {
        const slot = this.#slot(parent, previous ?? null, shown.block)
        const key = this.#keyAt(slot)
        this.#make((id) => ({ type: 'moveBlock', version, id, block: shown.block, place: { parent: slot.parent, key } }))
      }
      const placed = this.#shownOf(block)
      if (placed !== undefined) {
        this.#place(block.children, placed.block, editorText, cursor, rank)
      }
    }
  }

  /**
   * Inserts the block for `block`, which the editor made right after `previous` and before `next`: an empty block
   * before the block that holds the cursor at its start (Enter there); the second part of the block before it when
   * that block had the text of both, with what a selection covered between them (Enter inside it); or else a block
   * with its marker at the end of the text of the block before it in the page.
   */
  #insert(
    block: EditorBlock,
    previous: EditorBlock | undefined,
    next: EditorBlock | undefined,
    parent: BlockId | null,
    editorText: ReadonlyMap<string, readonly string[]>,
    cursor: Cursor | null,
    stable: ReadonlySet<string>,
  ): void {
    const content = contentOf(block)
    const text = editorText.get(block.id) ?? []
    const after = this.#shownOf(next)
    const divided = this.#shownOf(previous)
    const had = divided === undefined ? [] : characters(divided.elements).map((character) => character.character)
    const kept = previous === undefined ? [] : (editorText.get(previous.id) ?? [])
    let inserted: Id
    if (text.length === 0 && block.children.length === 0 && next !== undefined && after !== undefined && stable.has(next.id) && cursor?.block === next.id && cursor.offset === 0) {
      const at = this.#replica.positionBefore(after.block)
      inserted = this.#make((id) => ({ type: 'insertBlock', version, id, at, place: after.place, content })).id
    } else if (
      previous?.children.length === 0 &&
      divided !== undefined &&
      divided.content.type !== 'pageBlock' &&
      kept.length + text.length <= had.length &&
      equal(had.slice(0, kept.length), kept) &&
      equal(had.slice(had.length - text.length), text)
    ) {
      inserted = this.#divide(divided, had.length - text.length, content)
    } else {
      const slot = this.#slot(parent, this.#shownOf(previous) ?? null, null)
      const before = this.#shownOf(previous === undefined ? undefined : last(previous)) ?? (parent === null ? undefined : this.#shown().byKey.get(idKey(parent))?.block)
      const end = before === undefined ? null : this.#tail(before)
      const key = this.#keyAt(slot, end)
      const at = this.#replica.positionAfter(end)
      inserted = this.#make((id) => ({ type: 'insertBlock', version, id, at, place: { parent: slot.parent, key }, content })).id
    }
    this.#made.set(block.id, idKey(inserted))
  }

  /**
   * Divides `divided` after `offset` characters of the text it shows. The new block takes its key, unless its marker
   * would then not come between the markers of the blocks it goes between, as when the text where it is divided was
   * joined to it from earlier in the sequence; then it takes a key of its own. For each join point the division falls
   * in that has text after it, from the innermost out, one more new block, inserted right after that join point,
   * takes that text and is joined at the end of the text of the new block before it.
   *
   * @returns the id of the new block.
   */
  #divide(divided: ShownBlock, offset: number, content: BlockContent): Id {
    const shown = characters(divided.elements)
    const after = offset === 0 ? divided.block : (shown[offset - 1] as Character).id
    const siblings = this.#replica.children(divided.place.parent)
    const index = siblings.findIndex((sibling) => idKey(sibling.block) === idKey(divided.block)) + 1
    const next = siblings[index]
    const ordered =
      (offset === 0 || this.#replica.precedes(divided.block, after)) &&
      (next === undefined || next.key !== divided.place.key || this.#replica.precedes(after, next.block))
    const place: TreePlace = ordered ? divided.place : { parent: divided.place.parent, key: this.#keyAt({ parent: divided.place.parent, siblings, index }) }
    // The join points around the place of the division, outermost first, each with what follows it where it is
    const path = offset === 0 ? [] : pathTo(divided.elements, after)
    const at = this.#replica.positionAfter(after)
    const block = this.#make((id) => ({ type: 'insertBlock', version, id, at, place, content })).id
    let end = this.#end(path.at(-1)?.after ?? [], block)
    for (const { joinPoint, around } of path.slice(0, -1).reverse()) {
      if (around.length === 0) {
        continue
      }
      const extra = this.#make((id) => ({ type: 'insertBlock', version, id, at: this.#replica.positionAfter(joinPoint), place, content: { type: 'text' } })).id
      const at = this.#replica.positionAfter(end)
      this.#make((id) => ({ type: 'joinBlock', version, id, block: extra, at }))
      end = this.#end(around, extra)
    }
    return block
  }

  /** The keys of the ids of the characters `before` selected, read before the change touches the replica. */
  #selectedCharacters(before: Selection | null): ReadonlySet<string> {
    if (before === null) {
      return new Set()
    }
    const of = (block: string) => characters(this.#shown().byKey.get(this.#made.get(block) ?? block)?.block.elements ?? [])
    const selected =
      before.from.block === before.to.block
        ? of(before.from.block).slice(before.from.offset, before.to.offset)
        : [...of(before.from.block).slice(before.from.offset), ...of(before.to.block).slice(0, before.to.offset)]
    return new Set(selected.map((character) => idKey(character.id)))
  }

  /**
   * Updates the content of the block of `block` and edits its text, if they differ from those of the editor.
   * `replaced` are the characters selected before the change, which it deletes all if it replaced them with other text,
   * or with any text if `pasted`.
   */
  #write(block: EditorBlock, cursor: Cursor | null, replaced: ReadonlySet<string>, pasted: boolean): void {
    const shown = this.#shownOf(block)
    if (shown === undefined) {
      return
    }
    const content = contentOf(block)
    if (content.type !== 'pageBlock' && !shows(shown.content, content)) {
      this.#make((id) => ({ type: 'updateBlock', version, id, block: shown.block, content }))
    }
    const before = characters(shown.elements)
    const text = before.map((character) => character.character)
    const change =
      replacement(text, textOf(block), before.map((character) => replaced.has(idKey(character.id))), pasted) ??
      diff(text, textOf(block), cursor?.block === block.id ? cursor.offset : null)
    // An operation longer than a Submit edit Editing reads, as for a long paste or one over a long selection, goes in
    // several: a deletion with part of the ranges each, an insertion with part of the text each, right after the last
    // character of the one before
    for (let ranges = rangesOf(change.deleted.map((index) => (before[index] as Character).id)); ranges.length > 0; ) {
      const deleted = this.#make((id) => fitting(ranges, (part) => ({ type: 'deleteText', version, id, ranges: part })))
      ranges = ranges.slice(deleted.ranges.length)
    }
    for (const run of change.inserted) {
      // At the end of the text, after its last element, where a block joined to it goes too
      let after = run.after === before.length - 1 ? this.#end(shown.elements, shown.block) : run.after < 0 ? shown.block : (before[run.after] as Character).id
      for (let left = run.text; left.length > 0; ) {
        const at = this.#replica.positionAfter(after)
        const inserted = this.#make((id) => fitting(left, (text) => ({ type: 'insertText', version, id, at, text: text.join('') })))
        const length = characterCount(inserted.text)
        left = left.slice(length)
        after = { replica: inserted.id.replica, counter: inserted.id.counter + length - 1 }
      }
    }
  }

  /**
   * Sets the marks that bring the styles of the text of the block of `block`, which is already the text of the editor,
   * to the styles the editor shows: for each style, one mark over each run of characters that needs the same change and
   * lies in one run of the sequence, which no join point breaks, with the edges of `Replica.anchors`. A line break takes
   * the change the text on both sides of it needs, if the same, so that a mark over a selection across it is one, and
   * otherwise keeps its styles; a character in inline code shows no style but that one, so its others stay as they are.
   */
  #style(block: EditorBlock): void {
    const shown = this.#shownOf(block)
    if (shown === undefined || shown.content.type === 'code') {
      return
    }
    // ponytail: compares every character of the page at each change, as the text diff does; comparing only the blocks BlockNote reports as changed would make it as long as the change
    const editor = stylesOf(block)
    const replica = perCharacter(shown.text)
    const shownCharacters = runsOf(shown.elements)
    const characters = shownCharacters.map(({ character }) => character)
    for (const mark of MARKS) {
      let run: { readonly first: Id; last: Id; readonly along: number; readonly applied: boolean; readonly url: string | undefined } | null = null
      const set = ({ first, last, applied, url }: NonNullable<typeof run>) => {
        const { start, end } = this.#replica.anchors(mark, first, last)
        this.#make((id) => ({ type: 'setMark', version, id, mark, applied, ...(url !== undefined && { url }), start, end }))
      }
      const changes = characters.map((character, index) => (character === '\n' ? null : change(mark, editor[index] ?? {}, replica[index] ?? {})))
      const bridged = changes.map((wanted, index) => {
        const sides = characters[index] === '\n' ? around(characters, index) : null
        const [before, after] = sides === null ? [null, null] : [changes[sides[0]] ?? null, changes[sides[1]] ?? null]
        return before !== null && after !== null && before.applied === after.applied && before.url === after.url ? before : wanted
      })
      for (const [index, { id, along }] of shownCharacters.entries()) {
        const wanted = bridged[index] ?? null
        if (run !== null && (wanted === null || wanted.applied !== run.applied || wanted.url !== run.url || along !== run.along)) {
          set(run)
          run = null
        }
        if (wanted !== null) {
          run ??= { first: id, last: id, along, ...wanted }
          run.last = id
        }
      }
      if (run !== null) {
        set(run)
      }
    }
  }

  /** Deletes the blocks the replica shows and the editor no longer does, but not those nested in one it deletes. */
  #delete(present: ReadonlySet<string>): void {
    const visit = (blocks: readonly ShownBlock[]): void => {
      for (const shown of blocks) {
        if (present.has(idKey(shown.block))) {
          visit(shown.children)
        } else {
          this.#make((id) => ({ type: 'deleteBlock', version, id, block: shown.block }))
        }
      }
    }
    visit(this.#shown().roots)
  }

  /**
   * Where a block goes to show right after `previous`, or first under `parent` when `previous` is `null`: among the
   * children of the parent of `previous`, or of the first block shown under `parent`, which may be a block joined to
   * another that they took the place of. `except` is the block that goes there, left out of its siblings.
   */
  #slot(parent: BlockId | null, previous: ShownBlock | null, except: BlockId | null): Slot {
    const view = this.#shown()
    const others = <T extends { readonly block: BlockId }>(blocks: readonly T[]): T[] =>
      blocks.filter((other) => except === null || idKey(other.block) !== idKey(except))
    const first = previous === null ? others(parent === null ? view.roots : (view.byKey.get(idKey(parent))?.block.children ?? []))[0] : undefined
    const anchor = previous ?? first
    const into = anchor === undefined ? parent : anchor.place.parent
    const siblings = others(this.#replica.children(into))
    const index = anchor === undefined ? 0 : siblings.findIndex((sibling) => idKey(sibling.block) === idKey(anchor.block)) + (previous === null ? 0 : 1)
    return { parent: into, siblings, index }
  }

  /**
   * The key of a block that goes at the index of `slot`. Between two siblings with the same key it takes that key as
   * well when its marker, right after `after`, comes between theirs; otherwise the siblings with that key on one side
   * first move to keys of their own.
   */
  #keyAt(slot: Slot, after: Id | null = null): string {
    const left = slot.siblings[slot.index - 1]
    const right = slot.siblings[slot.index]
    if (
      after !== null &&
      left !== undefined &&
      right?.key === left.key &&
      (idKey(after) === idKey(left.block) || this.#replica.precedes(left.block, after)) &&
      this.#replica.precedes(after, right.block)
    ) {
      return left.key
    }
    const { key, moves } = insertionKeys(slot.siblings.map((sibling) => sibling.key), slot.index)
    for (const move of moves) {
      const block = (slot.siblings[move.index] as TreeChild).block
      this.#make((id) => ({ type: 'moveBlock', version, id, block, place: { parent: slot.parent, key: move.key } }))
    }
    return key
  }

  /**
   * The element after which what goes at the end of `elements` goes: the last of them, a character or a join point,
   * so that it comes after the text shown there as well, or `start` when there is none.
   */
  #end(elements: readonly ShownElement[], start: Id): Id {
    return elements.at(-1)?.id ?? start
  }

  /**
   * The element after which the marker of a block goes to come after the text of `block`: the end of that text, or, for
   * a page block, which has none, the end of the text its marker is in, so that the new marker takes none of the
   * characters there, as one typed after the marker of the page block at the same time as it was inserted.
   */
  #tail(block: ShownBlock): Id {
    return block.content.type === 'pageBlock' ? this.#replica.textEnd(block.block) : this.#end(block.elements, block.block)
  }

  #make<T extends Operation>(build: (id: Id) => T): T {
    const operation = build({ replica: this.#number, counter: this.#replica.counter + 1 })
    const hosts = this.#read !== null && operation.type === 'insertBlock' ? this.#replica.hosts() : null
    this.#replica.apply(operation)
    this.#operations.push(operation)
    for (const block of this.#touched(operation)) {
      this.#read?.delete(idKey(block))
    }
    // A new block takes from the block it divides the join points that follow its marker, and that can change which of
    // the join points of a block shows its text: the text then moves from a block to another, both read again
    for (const key of hosts === null ? [] : moved(hosts, this.#replica.hosts())) {
      this.#read?.delete(key)
    }
    this.#view = null
    return operation
  }

  /**
   * The blocks whose content or text `operation`, just applied, may have changed: the block it names and the block that
   * shows the text it changes, a block the text of another block is joined to included. An operation of the adapter
   * has a greater id than any other the replica holds, so a join it makes leaves the others as they were; a block it
   * inserts may not, which `#make` checks.
   */
  #touched(operation: Operation): BlockId[] {
    const shownIn = (element: Id): BlockId[] => {
      const block = this.#replica.blockOf(element)
      return block === null ? [] : [block]
    }
    switch (operation.type) {
      case 'insertText':
        return shownIn(operation.id)
      case 'deleteText':
        return operation.ranges.flatMap(({ replica, counter, length }) => Array.from({ length }, (_, offset) => shownIn({ replica, counter: counter + offset })).flat())
      case 'setMark':
        return shownIn(operation.start.element)
      case 'insertBlock': {
        const divided = this.#replica.divides(operation.id)
        return [operation.id, ...(divided === null ? [] : shownIn(divided))]
      }
      case 'joinBlock':
        return [operation.block, ...shownIn(operation.id)]
      case 'updateBlock':
        return [operation.block]
      case 'deleteBlock':
        return [operation.block, ...shownIn(operation.block)]
      case 'moveBlock':
        return []
    }
  }

  /**
   * The blocks the replica shows, read from it: the tree each time an operation may have changed it, and the content
   * and the text of a block only the first time during a change, and again after an operation touches it.
   */
  #shown(): View {
    if (this.#view === null) {
      const show = (node: TreeNode): ShownBlock => {
        const key = idKey(node.block)
        const read = this.#read?.get(key) ?? this.#replica.block(node.block)
        this.#read?.set(key, read)
        return { block: node.block, place: node.place, ...read, children: node.children.map(show) }
      }
      const roots = this.#replica.outline().map(show)
      const order: ShownBlock[] = []
      const byKey = new Map<string, { block: ShownBlock; parent: ShownBlock | null }>()
      const visit = (blocks: readonly ShownBlock[], parent: ShownBlock | null): void => {
        for (const block of blocks) {
          order.push(block)
          byKey.set(idKey(block.block), { block, parent })
          visit(block.children, block)
        }
      }
      visit(roots, null)
      this.#view = { roots, order, byKey }
    }
    return this.#view
  }

  /** The block of the replica that the editor block `id` stands for, if the replica shows it. */
  blockOf(id: string): Id | undefined {
    return this.#shown().byKey.get(this.#made.get(id) ?? id)?.block.block
  }

  /** The id of the editor block that stands for `block` of the replica. */
  editorIdOf(block: Id): string {
    const key = idKey(block)
    for (const [id, made] of this.#made) {
      if (made === key) {
        return id
      }
    }
    return key
  }

  /** The key of the block of `block`: the one inserted for it, or its id. */
  #key(block: EditorBlock): string {
    return this.#made.get(block.id) ?? block.id
  }

  /** The block the replica shows for `block`, if it shows one that is a page block when `block` is one, and no other. */
  #shownOf(block: EditorBlock | undefined): ShownBlock | undefined {
    const shown = block === undefined ? undefined : this.#shown().byKey.get(this.#key(block))?.block
    return shown !== undefined && block !== undefined && (shown.content.type === 'pageBlock') === (block.type === 'pageBlock') ? shown : undefined
  }
}

type Slot = { readonly parent: BlockId | null; readonly siblings: readonly TreeChild[]; readonly index: number }

/**
 * Calls `submit` with the operations of every change of `editor`, applied to the replica of `adapter`, and shows the
 * remote operations that waited for a composition once it ends.
 *
 * @returns the function that stops it.
 */
export function track(editor: Editor, adapter: Adapter, submit: (operations: Operation[]) => void): () => void {
  // An editor opened on `editorBlocks` shows no style on its line breaks, since BlockNote gives them none
  adapter.receive(editor, [])
  // A composition does not always end with compositionend: a key pressed outside it ends it, and Android drops one after
  // 5 s of inactivity, so the operations that wait are checked on a timer, which runs after ProseMirror reads what the
  // input method wrote last
  const composed = setInterval(() => adapter.waiting && adapter.receive(editor, [], () => {}), 50)
  let before: Selection | null = null
  let pasted = false
  // Called while the editor still shows what it showed before the change
  const remember = editor.onBeforeChange(({ tr }) => {
    before = selectionOf(editor)
    pasted = tr.getMeta('uiEvent') === 'paste'
  })
  const stop = editor.onChange((editor, { getChanges }) => {
    const moved = new Set(getChanges().flatMap((change) => (change.type === 'move' ? [change.block.id] : [])))
    const operations = adapter.edit(editor.document, cursorOf(editor), before, moved, pasted)
    if (operations.length > 0) {
      submit(operations)
    }
  })
  return () => {
    remember()
    stop()
    clearInterval(composed)
  }
}

/**
 * Where the cursor of `editor` is, at the head of its selection, or `null` when it is not in a text. It relies on the
 * shape of the BlockNote schema, which is not documented: the text of a block is the inline content of the node right
 * inside its `blockContainer`, which carries the id of the block, and a line break in it counts as one character.
 */
export function cursorOf(editor: Editor): Cursor | null {
  return cursorAt(editor.prosemirrorState.selection.$head)
}

/** What is selected in `editor`, or `null` when the selection does not start and end in a text. */
export function selectionOf(editor: Editor): Selection | null {
  const { $from, $to } = editor.prosemirrorState.selection
  const from = cursorAt($from)
  const to = cursorAt($to)
  return from === null || to === null ? null : { from, to }
}

function cursorAt($position: ResolvedPos): Cursor | null {
  const container = $position.parent.inlineContent && $position.depth > 0 ? $position.node($position.depth - 1) : null
  if (container?.type.name !== 'blockContainer') {
    return null
  }
  return { block: String(container.attrs['id']), offset: [...$position.parent.textBetween(0, $position.parentOffset, undefined, '\n')].length }
}

/**
 * The blocks of the editor for the blocks the replica shows, each with the key of its id as its id; for an empty page,
 * the one empty paragraph BlockNote needs.
 */
export function editorBlocks(blocks: readonly ShownBlock[]): EditorPartialBlock[] {
  return blocks.length === 0 ? [{ type: 'paragraph' }] : partials(blocks)
}

function partials(blocks: readonly ShownBlock[]): EditorPartialBlock[] {
  return blocks.map((shown) => ({ ...partial(shown, idKey(shown.block)), children: partials(shown.children) }))
}

/** The block of the editor with the id `id` for `shown`, with its styled text but without the blocks under it. */
function partial(shown: ShownBlock, id: string): EditorPartialBlock {
  const content = inline(shown.text)
  switch (shown.content.type) {
    case 'text':
      return { id, type: 'paragraph', content }
    case 'heading':
      return { id, type: 'heading', props: { level: shown.content.level }, content }
    case 'bulletedList':
      return { id, type: 'bulletListItem', content }
    case 'numberedList':
      return { id, type: 'numberedListItem', content }
    case 'toDo':
      return { id, type: 'checkListItem', props: { checked: shown.content.checked }, content }
    case 'code':
      return { id, type: 'codeBlock', props: { language: languageOf(shown.content) }, content: shown.text.map((span) => span.text).join('') }
    case 'pageBlock':
      return { id, type: 'pageBlock', props: { subPage: shown.content.subPage } }
  }
}

/**
 * Edits the text of the block of the editor with the id `id` from the characters `old` to the characters `now`: it
 * deletes the runs of characters no longer there and inserts the new ones, telling them by their ids, and keeps the
 * others, as many as it can in their order, so that the steps are as small as the change.
 */
function retext(tr: Transaction, id: string, old: readonly Character[], now: readonly Character[]): void {
  const at = new Map(old.map((character, index) => [idKey(character.id), index]))
  const common = now.flatMap((character) => {
    const index = at.get(idKey(character.id))
    return index === undefined ? [] : [{ id: idKey(character.id), at: index, weight: 1 }]
  })
  // A character comes back out of its order only when a concurrent join moves the text it is in
  const kept = common.every((entry, index) => index === 0 || entry.at > (common[index - 1] as { at: number }).at) ? new Set(common.map((entry) => entry.id)) : longestRun(common)
  const gone = (character: Character | undefined) => character !== undefined && !kept.has(idKey(character.id))
  for (let end = old.length; end > 0; ) {
    let start = end
    while (gone(old[start - 1])) {
      start--
    }
    if (start < end) {
      tr.delete(positionIn(tr.doc, id, start), positionIn(tr.doc, id, end))
    }
    end = start - 1
  }
  for (let start = 0; start < now.length; ) {
    let end = start
    while (gone(now[end])) {
      end++
    }
    if (end > start) {
      const text = now.slice(start, end).map((character) => character.character).join('')
      const position = positionIn(tr.doc, id, start)
      tr.insert(position, inlineContentToNodes(text, tr.doc.type.schema, tr.doc.resolve(position).parent.type.name))
    }
    start = end + 1
  }
}

/**
 * Where each element a cursor can be anchored to shows: each character shown, and the start of each block that holds
 * text, which for a joined block is its join point; and the length of the text of each block.
 */
function placesOf(view: View): Places {
  const at = new Map<string, Place>()
  const lengths = new Map<string, number>()
  for (const shown of view.order.filter((block) => block.content.type !== 'pageBlock')) {
    const block = idKey(shown.block)
    at.set(block, { block, offset: 0, character: false })
    let offset = 0
    // Without recursion, since a chain of joins is as deep as it is long
    const stack = shown.elements.toReversed()
    for (let element = stack.pop(); element !== undefined; element = stack.pop()) {
      if ('character' in element) {
        at.set(idKey(element.id), { block, offset, character: true })
        offset++
      } else {
        at.set(idKey(element.joins), { block, offset, character: false })
        pushReversed(stack, element.elements)
      }
    }
    lengths.set(block, offset)
  }
  return { at, lengths }
}

/**
 * Where the cursor anchored at `anchor` goes, in the block with the key it names, when the editor shows what `places`
 * locates. When its element no longer shows, the cursor goes right after the nearest element on its left in `order`,
 * the elements as the editor showed them, that still shows; the start of a selection, anchored right before its first
 * character, goes first right before the nearest one on its right that still shows, up to the element of `end`.
 */
function locate(anchor: Anchor, places: Places, order: readonly string[], end: Anchor | null = null): Cursor | null {
  let place = places.at.get(idKey(anchor.element))
  let side = anchor.side
  if (place === undefined) {
    const at = order.indexOf(idKey(anchor.element))
    const bound = end === null ? -1 : order.indexOf(idKey(end.element))
    const right = side === 'before' ? order.slice(at + 1, bound + 1).find((key) => places.at.has(key)) : undefined
    const left = order.slice(0, Math.max(at, 0)).findLast((key) => places.at.has(key))
    place = places.at.get(right ?? left ?? '')
    side = right !== undefined ? 'before' : side === 'end' ? 'end' : 'after'
  }
  if (place === undefined) {
    return null
  }
  if (side === 'end') {
    const joined = anchor.next === undefined ? undefined : places.at.get(anchor.next)
    return { block: place.block, offset: joined?.block === place.block && !joined.character ? joined.offset : (places.lengths.get(place.block) ?? 0) }
  }
  return { block: place.block, offset: place.offset + (place.character && side === 'after' ? 1 : 0) }
}

/** Pushes `elements` on `stack` from the last to the first, one at a time, since a joined text may be longer than the arguments a call takes. */
function pushReversed<T>(stack: T[], elements: readonly T[]): void {
  for (let index = elements.length - 1; index >= 0; index--) {
    stack.push(elements[index] as T)
  }
}

/**
 * The ProseMirror position `offset` characters into the text of the block of the editor with the id `block`, counted
 * as `cursorAt` counts them, which converts the other way. It relies on the shape of the BlockNote schema, which is not
 * documented: the text of a block is the inline content of the first node inside its `blockContainer`, and a line
 * break in it is a node of its own.
 */
function positionIn(doc: Transaction['doc'], block: string, offset: number): number {
  const container = getNodeById(block, doc)
  const content = container?.node.firstChild
  if (container === undefined || content === null || content === undefined || !content.inlineContent) {
    throw new Error(`the block ${block} of the editor has no text`)
  }
  let position = container.posBeforeNode + 2
  let left = offset
  for (let index = 0; index < content.childCount && left > 0; index++) {
    const child = content.child(index)
    const taken = child.isText ? [...(child.text ?? '')].slice(0, left) : ['\n']
    position += child.isText ? taken.join('').length : child.nodeSize
    left -= taken.length
  }
  return position
}

/** The content of the block of the CRDT for a block of the editor: its type and the fields of that type. */
function contentOf(block: EditorBlock): BlockContent {
  switch (block.type) {
    case 'paragraph':
      return { type: 'text' }
    case 'heading':
      // The schema allows the levels 1 to 6 only
      return { type: 'heading', level: block.props.level as HeadingLevel }
    case 'bulletListItem':
      return { type: 'bulletedList' }
    case 'numberedListItem':
      return { type: 'numberedList' }
    case 'checkListItem':
      return { type: 'toDo', checked: block.props.checked }
    case 'codeBlock':
      // The plain text of the editor is a code block without a language
      return block.props.language === 'text' || block.props.language === '' ? { type: 'code' } : { type: 'code', language: block.props.language }
    case 'pageBlock':
      return { type: 'pageBlock', subPage: block.props.subPage }
  }
}

/**
 * The characters of the text of a block of the editor, each a Unicode code point. A line or paragraph separator counts
 * as a line feed, and any other character a text of the CRDT cannot hold, a control character other than a tab or a
 * line feed or half of a surrogate pair, as U+FFFD, so that the editor and the replica read the same text.
 */
function textOf(block: EditorBlock): string[] {
  if (!Array.isArray(block.content)) {
    return []
  }
  const text = block.content.map((item) => (item.type === 'link' ? item.content.map((styled) => styled.text).join('') : item.text)).join('')
  return [...text].map((character) => (/[\u2028\u2029]/u.test(character) ? '\n' : /^[\p{Cc}\p{Cs}]$/u.test(character) && !/[\t\n]/u.test(character) ? '\uFFFD' : character))
}

/** The styles of each character of the text of a block of the editor, as `textOf` counts them, named as the CRDT names them. */
function stylesOf(block: EditorBlock): Styles[] {
  if (!Array.isArray(block.content)) {
    return []
  }
  return block.content.flatMap((item) =>
    (item.type === 'link' ? item.content : [item]).flatMap((text) => {
      const styles = crdtStyles(text.styles, item.type === 'link' ? item.href : undefined)
      return Array.from([...text.text], () => styles)
    }),
  )
}

/** The styles of each character of `spans`. */
function perCharacter(spans: readonly Span[]): Styles[] {
  return spans.flatMap((span) => Array.from([...span.text], () => span.styles))
}

/**
 * The change of the style `mark` that brings a character with the styles `replica` in the replica to show the styles
 * `editor` it has in the editor, or `null` if it shows them already. Inline code in the editor excludes the other
 * styles: a character in inline code in both shows only that one, whatever others concurrent marks left in the replica,
 * while one the user just put in inline code loses there the styles the editor dropped.
 */
function change(mark: Mark, editor: Styles, replica: Styles): { readonly applied: boolean; readonly url: string | undefined } | null {
  if ((editor.code === true && replica.code === true && mark !== 'code') || editor[mark] === replica[mark]) {
    return null
  }
  return { applied: editor[mark] !== undefined, url: mark === 'link' ? editor.link : undefined }
}

/** The styles of a text of the editor, in a link to `link` if given, as the CRDT names them. */
function crdtStyles(styles: Readonly<Record<string, unknown>>, link: string | undefined): Styles {
  const named: { -readonly [K in keyof Styles]: Styles[K] } = {}
  for (const [mark, name] of STYLES) {
    if (styles[name] === true) {
      named[mark] = true
    }
  }
  if (link !== undefined) {
    named.link = link
  }
  return named
}

/** The styles `styles` of the CRDT that the editor shows: inline code excludes the others there. */
function visible(styles: Styles): Styles {
  return styles.code === true ? { code: true } : styles
}

/** The text of `spans` as inline content of the editor, with the styles it shows of theirs, links included. */
function inline(spans: readonly Span[]): Exclude<EditorPartialBlock['content'], undefined | string> {
  return spans.map(({ text, styles }) => {
    const shown = visible(styles)
    const named: { -readonly [K in keyof EditorStyles]: EditorStyles[K] } = {}
    for (const [mark, name] of STYLES) {
      if (shown[mark] === true) {
        named[name] = true
      }
    }
    const styled = { type: 'text' as const, text, styles: named }
    return shown.link === undefined ? styled : { type: 'link' as const, href: shown.link, content: [styled] }
  })
}

/**
 * Adds and removes marks in `tr` so that the text of each block of the editor shows the styles of the block of the
 * replica `shown` gives for its id, those the editor can show: on a line break those the text on both sides of it
 * shares, and in a code block none at all.
 */
function restyle(tr: Transaction, shown: ReadonlyMap<string, ShownBlock>): void {
  const marks = tr.doc.type.schema.marks
  const changes: { readonly from: number; to: number; readonly styles: Styles; readonly key: string }[] = []
  tr.doc.descendants((node, position) => {
    const block = node.type.name === 'blockContainer' ? shown.get(String(node.attrs['id'])) : undefined
    const content = node.firstChild
    if (block === undefined || content === null || !content.inlineContent || content.type.spec.code === true) {
      return !node.inlineContent
    }
    const wanted = perCharacter(block.text)
    const characters = block.text.flatMap((span) => [...span.text])
    let index = 0
    let at = position + 2
    content.forEach((child) => {
      if (!child.isText) {
        // A line break takes the styles the text on both sides of it shares: they show for what is typed right after it,
        // and a link around it stays one
        const sides = around(characters, index)
        const styles = sides === null ? {} : shared(visible(wanted[sides[0]] ?? {}), visible(wanted[sides[1]] ?? {}))
        const key = styleKey(styles)
        if (key !== styleKey(crdtStyles(Object.fromEntries(child.marks.map((mark) => [mark.type.name, true])), linkOf(child.marks)))) {
          changes.push({ from: at, to: at + child.nodeSize, styles, key: `line break ${key}` })
        }
        index++
        at += child.nodeSize
        return
      }
      const has = styleKey(crdtStyles(Object.fromEntries(child.marks.map((mark) => [mark.type.name, true])), linkOf(child.marks)))
      for (const character of child.text ?? '') {
        const styles = visible(wanted[index] ?? {})
        const key = styleKey(styles)
        const last = changes.at(-1)
        if (key !== has && last?.to === at && last.key === key) {
          last.to += character.length
        } else if (key !== has) {
          changes.push({ from: at, to: at + character.length, styles, key })
        }
        index++
        at += character.length
      }
    })
    return true
  })
  for (const { from, to, styles } of changes) {
    // The marks it drops first, since inline code excludes the others
    for (const [mark, name] of [...STYLES, ['link', 'link'] as const]) {
      const type = marks[name]
      if (type !== undefined && styles[mark] === undefined) {
        tr.removeMark(from, to, type)
      }
    }
    for (const [mark, name] of [...STYLES, ['link', 'link'] as const]) {
      const type = marks[name]
      const value = styles[mark]
      if (type !== undefined && value !== undefined) {
        tr.addMark(from, to, type.create(mark === 'link' ? { href: value } : null))
      }
    }
  }
}

/** The indices of the characters nearest to the one at `index` in `characters`, on each side, that are no line break, or `null` if a side has none. */
function around(characters: readonly string[], index: number): readonly [number, number] | null {
  let before = index - 1
  while (before >= 0 && characters[before] === '\n') {
    before--
  }
  let after = index + 1
  while (after < characters.length && characters[after] === '\n') {
    after++
  }
  return before < 0 || after >= characters.length ? null : [before, after]
}

/** The styles that `a` and `b` both have, a link only to the same URL. */
function shared(a: Styles, b: Styles): Styles {
  return Object.fromEntries(MARKS.flatMap((mark) => (a[mark] !== undefined && a[mark] === b[mark] ? [[mark, a[mark]]] : [])))
}

/** The URL of the link among the marks `marks` of the editor, if there is one. */
function linkOf(marks: readonly Transaction['doc']['marks'][number][]): string | undefined {
  const href = marks.find((mark) => mark.type.name === 'link')?.attrs['href']
  return typeof href === 'string' ? href : undefined
}

/** A key that equal styles share. */
function styleKey(styles: Styles): string {
  return JSON.stringify(MARKS.map((mark) => styles[mark] ?? null))
}

/** Whether a block of the editor with `content`, made from a block with `shown`, still shows that block as it is. */
function shows(shown: BlockContent, content: BlockContent): boolean {
  if (shown.type === 'code' && content.type === 'code') {
    return languageOf(shown) === (content.language ?? 'text')
  }
  return JSON.stringify(content) === JSON.stringify(shown)
}

/** The language the editor shows a code block in: plain text, when it does not offer the language of the block. */
function languageOf(content: CodeContent): string {
  return content.language !== undefined && languages.includes(content.language) ? content.language : 'text'
}

/** Whether `block` is an empty paragraph with no blocks under it. */
function blank(block: EditorBlock): boolean {
  return block.type === 'paragraph' && textOf(block).length === 0 && block.children.length === 0
}

/** The characters `elements` show, in their order, those of the texts shown at their join points included. */
function characters(elements: readonly ShownElement[]): Character[] {
  const shown: Character[] = []
  // Without recursion, since a chain of joins is as deep as it is long
  const stack = elements.toReversed()
  for (let element = stack.pop(); element !== undefined; element = stack.pop()) {
    if ('character' in element) {
      shown.push(element)
    } else {
      pushReversed(stack, element.elements)
    }
  }
  return shown
}

/**
 * The characters `elements` show, as `characters` gives them, each with the number of the run of the sequence it is
 * in: the text of one block that no join point breaks, so that a join point starts a run, and so does the text after it.
 */
function runsOf(elements: readonly ShownElement[]): (Character & { readonly along: number })[] {
  const shown: (Character & { readonly along: number })[] = []
  let along = 0
  // Without recursion, since a chain of joins is as deep as it is long; `null` marks the end of a joined text
  const stack: (ShownElement | null)[] = elements.toReversed()
  for (let element = stack.pop(); element !== undefined; element = stack.pop()) {
    if (element === null) {
      along++
    } else if ('character' in element) {
      shown.push({ id: element.id, character: element.character, along })
    } else {
      along++
      stack.push(null)
      pushReversed(stack, element.elements)
    }
  }
  return shown
}

/**
 * The join points from `elements` down to the character `id`, outermost first, each with the elements that follow it
 * where it is; the last entry has no join point, and `after` holds what follows the character itself. Empty if the
 * character is not there.
 */
function pathTo(elements: readonly ShownElement[], id: Id): { readonly joinPoint: Id; readonly around: readonly ShownElement[]; readonly after: readonly ShownElement[] }[] {
  type Step = { readonly joinPoint: Id; readonly around: readonly ShownElement[]; readonly after: readonly ShownElement[] }
  // Without recursion, since a chain of joins is as deep as it is long: each list to look in, with the path to it
  const stack: { readonly list: readonly ShownElement[]; readonly path: readonly Step[] }[] = [{ list: elements, path: [] }]
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    for (const [index, element] of entry.list.entries()) {
      if ('character' in element) {
        if (idKey(element.id) === idKey(id)) {
          return [...entry.path, { joinPoint: id, around: [], after: entry.list.slice(index + 1) }]
        }
      } else {
        stack.push({ list: element.elements, path: [...entry.path, { joinPoint: element.id, around: entry.list.slice(index + 1), after: [] }] })
      }
    }
  }
  return []
}

/** The blocks of the editor from the top down. */
function flatten(blocks: readonly EditorBlock[]): EditorBlock[] {
  return blocks.flatMap((block) => [block, ...flatten(block.children)])
}

/** The last block shown under `block`, as deep as it goes, or `block` itself. */
function last(block: EditorBlock): EditorBlock {
  const child = block.children.at(-1)
  return child === undefined ? block : last(child)
}

/**
 * The entries to keep in place: the run of entries in their order whose places `at` grow, with the greatest weight.
 *
 * @returns their ids.
 */
function longestRun(entries: readonly { readonly id: string; readonly at: number; readonly weight: number }[]): Set<string> {
  const best: number[] = []
  const from: number[] = []
  // ponytail: quadratic in the number of siblings, patience sorting makes it n log n for blocks with many children
  entries.forEach((entry, index) => {
    best[index] = entry.weight
    from[index] = -1
    for (let other = 0; other < index; other++) {
      const run = (best[other] as number) + entry.weight
      if ((entries[other] as { at: number }).at < entry.at && run > (best[index] as number)) {
        best[index] = run
        from[index] = other
      }
    }
  })
  const kept = new Set<string>()
  for (let index = best.indexOf(Math.max(...best)); index >= 0; index = from[index] as number) {
    kept.add((entries[index] as { id: string }).id)
  }
  return kept
}

/**
 * What turns `before` into `after`: the indexes of the characters of `before` deleted, and the runs of characters
 * inserted, each right after the character of `before` at `after`, or at the start when that is -1. The change lies in
 * one run of characters. When the cursor is in the block, at `cursor`, the run ends there, so that a character typed or
 * deleted among the same ones is the one where the cursor is; otherwise it starts as late as it can. Inside the run it
 * keeps as many characters as it can, as when a Markdown shortcut removes the marks around a word.
 */
function diff(
  before: readonly string[],
  after: readonly string[],
  cursor: number | null,
): TextChange {
  const length = Math.min(before.length, after.length)
  const same = (index: number) => before[index] === after[index]
  let prefix = 0
  while (cursor === null && prefix < length && same(prefix)) {
    prefix++
  }
  let suffix = 0
  const most = Math.min(length - prefix, cursor === null ? length : after.length - cursor)
  while (suffix < most && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) {
    suffix++
  }
  while (prefix < length - suffix && same(prefix)) {
    prefix++
  }
  const removed = before.slice(prefix, before.length - suffix)
  const added = after.slice(prefix, after.length - suffix)
  // ponytail: quadratic in the length of the run, so above a million pairs, as for a long paste over a long selection, it keeps nothing
  const common = removed.length * added.length > 1_000_000 ? null : commonFrom(removed, added)
  const at = (row: number, column: number) => common?.[row]?.[column] ?? 0
  const deleted: number[] = []
  const inserted: { after: number; text: string[] }[] = []
  let kept = prefix - 1
  let i = 0
  let j = 0
  while (i < removed.length || j < added.length) {
    if (i < removed.length && j < added.length && removed[i] === added[j] && at(i, j) === at(i + 1, j + 1) + 1) {
      kept = prefix + i
      i++
      j++
    } else if (j < added.length && (i === removed.length || at(i, j + 1) >= at(i + 1, j))) {
      const run = inserted.at(-1)
      if (run?.after === kept) {
        run.text.push(added[j] as string)
      } else {
        inserted.push({ after: kept, text: [added[j] as string] })
      }
      j++
    } else {
      deleted.push(prefix + i)
      i++
    }
  }
  return { deleted, inserted }
}

/** Throws `error`, if there is one. */
function rethrow(error?: unknown): void {
  if (error !== undefined) {
    throw error
  }
}

/** The indexes of the characters of a text deleted, and the runs of characters inserted, each right after the character at `after`. */
type TextChange = { readonly deleted: readonly number[]; readonly inserted: readonly { readonly after: number; readonly text: readonly string[] }[] }

/**
 * When `after` is `before` with the run of characters `selected` replaced by other text, or by any text if `pasted`,
 * the change that deletes the whole run and inserts that text in its place, as `diff` gives it: text pasted or typed
 * over a selection keeps none of the characters selected, even one equal to a character it brings, whose deletion by
 * someone else would take it away. Text equal to the selection that no paste brought is no change of the text, as when
 * a style is put on it.
 */
function replacement(before: readonly string[], after: readonly string[], selected: readonly boolean[], pasted: boolean): TextChange | null {
  const start = selected.indexOf(true)
  const next = selected.indexOf(false, start)
  const end = next < 0 ? before.length : next
  const rest = before.length - end
  if (start < 0 || after.length < start + rest || !equal(after.slice(0, start), before.slice(0, start)) || !equal(after.slice(after.length - rest), before.slice(end))) {
    return null
  }
  const text = after.slice(start, after.length - rest)
  if (!pasted && equal(text, before.slice(start, end))) {
    return null
  }
  return { deleted: Array.from({ length: end - start }, (_, index) => start + index), inserted: text.length === 0 ? [] : [{ after: start - 1, text }] }
}

/** For each pair of places in `a` and `b`, the length of the longest common subsequence of what follows them. */
function commonFrom(a: readonly string[], b: readonly string[]): number[][] {
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) {
    const row = table[i] as number[]
    const next = table[i + 1] as number[]
    for (let j = b.length - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? (next[j + 1] as number) + 1 : Math.max(next[j] as number, row[j + 1] as number)
    }
  }
  return table
}

/**
 * The operation `build` makes of the longest start of `items`, of one item at least, whose Submit edit is no longer than
 * the messages Editing reads.
 */
function fitting<T, O extends Operation>(items: readonly T[], build: (items: readonly T[]) => O): O {
  const fits = (count: number) => new TextEncoder().encode(encodeClientMessage({ type: 'submitEdit', operation: build(items.slice(0, count)) })).length <= MAX_MESSAGE_BYTES
  if (fits(items.length)) {
    return build(items)
  }
  let [low, high] = [1, items.length - 1]
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (fits(middle)) {
      low = middle
    } else {
      high = middle - 1
    }
  }
  return build(items.slice(0, low))
}

/** The ids as ranges of consecutive counters of one replica, in their order. */
function rangesOf(ids: readonly Id[]): IdRange[] {
  const ranges: { replica: ReplicaId; counter: number; length: number }[] = []
  for (const id of ids) {
    const range = ranges.at(-1)
    if (range?.replica === id.replica && range.counter + range.length === id.counter) {
      range.length++
    } else {
      ranges.push({ replica: id.replica, counter: id.counter, length: 1 })
    }
  }
  return ranges
}

function equal(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((character, index) => character === b[index])
}

/**
 * The keys of the blocks that show a different text when the blocks joined to another go from the hosts `before` to
 * the hosts `after` (see `Replica.hosts`): for a block whose host changed, the old host and the new one, the block
 * itself when it was or is no longer joined.
 */
function moved(before: ReadonlyMap<string, BlockId>, after: ReadonlyMap<string, BlockId>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].flatMap((key) => {
    const was = before.get(key)
    const is = after.get(key)
    return was !== undefined && is !== undefined && idKey(was) === idKey(is) ? [] : [was === undefined ? key : idKey(was), is === undefined ? key : idKey(is)]
  })
}

/** Makes `tr` empty the undo history of the editor in `state`, which prosemirror-history keeps as the state of its plugin, `history$`. */
function emptyHistory(state: EditorState, tr: Transaction): void {
  const history = state.plugins.find((plugin) => (plugin as unknown as { key: string }).key === 'history$')
  const init = history?.spec.state?.init
  if (history !== undefined && init !== undefined) {
    tr.setMeta(history, { historyState: init.call(history, {}, state) })
  }
}
