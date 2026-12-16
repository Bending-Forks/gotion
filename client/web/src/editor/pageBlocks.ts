import { createExtension, isAppleOS, selectedFragmentToHTML } from '@blocknote/core'
import { Fragment, Slice, type Node } from 'prosemirror-model'
import { Plugin, type EditorState, type Transaction } from 'prosemirror-state'

/** The type of the clipboard that tells, for each page block copied, the title and the address of its sub-page. */
const SUB_PAGES = 'gotion/sub-pages'

type Link = { title: string; url: string }

/**
 * What the editor does with page blocks, since one holds only a sub-page created with it, which Editing deletes for
 * good with its page block. A page block pasted, dropped from elsewhere or brought back by undo would hold a sub-page
 * that is not new, which Editing refuses, so:
 * - a copied page block pastes as a link to its sub-page, titled as the page block showed it;
 * - a cut page block stays until it is pasted in the same page, where it moves; pasted elsewhere it is a link, and the
 *   rest of the selection goes as usual;
 * - a page block dragged within the page moves, or drops as a link when the drop copies;
 * - undo and redo leave out a page block they would bring back, and keep the rest of the change;
 * - the user confirms any change of theirs that deletes a page block, with its sub-page.
 */
export const pageBlocks = createExtension(({ editor }) => {
  // The sub-pages of the page blocks of the last cut, until the next paste or copy
  let cut = new Set<string>()
  // The links on the clipboard of the paste or drop under way, by sub-page
  let links = new Map<string, Link>()
  // Whether the drop under way copies, by the key ProseMirror reads on it (Ctrl, Alt on a Mac)
  let copies = false

  const shown = (at: number) =>
    (editor.prosemirrorView?.nodeDOM(at) as Element | null | undefined)?.querySelector<HTMLAnchorElement>('a.page-block') ?? null
  const title = (link: Element | null) => link?.querySelector('.page-block-title')?.textContent?.trim() || 'Untitled'
  // The links of the page blocks at `held`, as the page shows them
  const linksOf = (held: Map<string, number>) =>
    new Map(
      [...held].flatMap(([subPage, at]) => {
        const link = shown(at)
        return link === null ? [] : [[subPage, { title: title(link), url: link.href }] as const]
      }),
    )

  // Copies or cuts a selection that holds page blocks as BlockNote does, adding their links
  const clip = (event: ClipboardEvent) => {
    cut = new Set()
    const view = editor.prosemirrorView
    const data = event.clipboardData
    if (view === undefined || data === null) {
      return
    }
    const { from, to } = view.state.selection
    const held = pageBlocksIn(view.state.doc, from, to)
    if (held.size === 0) {
      return
    }
    const { clipboardHTML, externalHTML, markdown } = selectedFragmentToHTML(view, editor)
    event.preventDefault()
    event.stopImmediatePropagation()
    data.clearData()
    data.setData('blocknote/html', clipboardHTML)
    data.setData('text/html', externalHTML)
    data.setData('text/plain', markdown)
    data.setData(SUB_PAGES, JSON.stringify(Object.fromEntries(linksOf(held))))
    if (event.type === 'cut' && view.editable) {
      cut = new Set(held.keys())
      view.dispatch(deleteAround(view.state, from, to, [...held.values()]))
    }
  }
  // The clipboard may come from any page: only a link with a title and an address goes
  const read = (data: DataTransfer | null) => {
    links = new Map()
    try {
      for (const [subPage, link] of Object.entries(JSON.parse(data?.getData(SUB_PAGES) || '{}') as Record<string, Partial<Link>>)) {
        if (typeof link.title === 'string' && link.title !== '' && typeof link.url === 'string') {
          links.set(subPage, { title: link.title, url: link.url })
        }
      }
    } catch {
      // Not a clipboard of Gotion
    }
  }

  return {
    key: 'pageBlocks',
    mount: ({ dom, signal }) => {
      // Before the handlers of BlockNote and ProseMirror on the same element
      const options = { capture: true, signal }
      dom.addEventListener('copy', (event) => clip(event as ClipboardEvent), options)
      dom.addEventListener('cut', (event) => clip(event as ClipboardEvent), options)
      dom.addEventListener('paste', (event) => read((event as ClipboardEvent).clipboardData), options)
      dom.addEventListener(
        'drop',
        (event) => {
          copies = (event as DragEvent)[isAppleOS() ? 'altKey' : 'ctrlKey']
          read((event as DragEvent).dataTransfer)
        },
        options,
      )
    },
    prosemirrorPlugins: [
      new Plugin({
        props: {
          transformPasted: (slice, view) => {
            const held = pageBlocksIn(view.state.doc)
            // A block dragged within the page moves, unless the drop copies, and so does one cut from it
            const dragged = view.dragging !== null
            const moves = (subPage: string) => held.has(subPage) && ((dragged && !copies) || cut.has(subPage))
            // A page block dragged and copied is a link, as the page shows it
            const known = dragged && copies ? new Map([...linksOf(held), ...links]) : links
            return new Slice(linked(slice.content, moves, known), slice.openStart, slice.openEnd)
          },
        },
        appendTransaction: (transactions, before, state) => {
          const pasted = transactions.some((tr) => tr.getMeta('uiEvent') === 'paste')
          // The key of the undo history, which marks its undo and redo
          const history = transactions.some((tr) => tr.getMeta('history$') !== undefined)
          if (!pasted && !history) {
            return null
          }
          const moved = pasted ? cut : new Set<string>()
          cut = pasted ? new Set() : cut
          const old = pageBlocksIn(before.doc)
          const tr = state.tr
          const removed: number[] = []
          // A page block cut and pasted is the one pasted, with the id of the one cut, which goes
          const ids = new Map<string, unknown>()
          const copies = new Map<string, number>()
          state.doc.descendants((node, at) => {
            const subPage = subPageOf(node)
            if (subPage === undefined) {
              return !node.isTextblock
            }
            const from = old.get(subPage)
            if (from === undefined && history) {
              removed.push(at)
            } else if (from !== undefined && moved.has(subPage) && mapped(transactions, from) === at) {
              removed.push(at)
              ids.set(subPage, node.attrs['id'])
            } else if (moved.has(subPage)) {
              copies.set(subPage, at)
            }
            return true
          })
          for (const [subPage, at] of copies) {
            if (ids.has(subPage)) {
              tr.setNodeMarkup(at, undefined, { ...state.doc.nodeAt(at)!.attrs, id: ids.get(subPage) })
            }
          }
          removed.reverse().forEach((at) => removeBlock(tr, at))
          return tr.docChanged ? tr : null
        },
        filterTransaction: (tr, state) => {
          // The changes of others and of the adapter are not the user's to confirm
          if (!tr.docChanged || tr.getMeta('addToHistory') === false) {
            return true
          }
          const after = pageBlocksIn(tr.doc)
          const gone = [...pageBlocksIn(state.doc)].filter(([subPage]) => !after.has(subPage))
          if (gone.length === 0) {
            return true
          }
          return confirm(
            gone.length === 1
              ? `Delete ${title(shown(gone[0]![1]))} with all its pages and discussions?`
              : `Delete ${gone.length} pages with all their pages and discussions?`,
          )
        },
      }),
    ],
  }
})()

/** The sub-page of `node` if it is the block of a page block. */
function subPageOf(node: Node): string | undefined {
  const content = node.type.name === 'blockContainer' ? node.firstChild : null
  return content?.type.name === 'pageBlock' ? String(content.attrs['subPage']) : undefined
}

/**
 * The page blocks between `from` and `to` in `doc`, by their sub-page, each at the position of its block. A page block
 * counts only if the range holds the page block itself, not just blocks nested in it.
 */
function pageBlocksIn(doc: Node, from = 0, to = doc.content.size): Map<string, number> {
  const found = new Map<string, number>()
  doc.nodesBetween(from, to, (node, at) => {
    const subPage = subPageOf(node)
    if (subPage !== undefined && from <= at + 1 && at + 1 + node.firstChild!.nodeSize <= to) {
      found.set(subPage, at)
    }
    return !node.isTextblock
  })
  return found
}

/** Where the block at `at` is after `transactions`, or -1 if they deleted it. */
function mapped(transactions: readonly Transaction[], at: number): number {
  for (const tr of transactions) {
    const result = tr.mapping.mapResult(at)
    if (result.deleted) {
      return -1
    }
    at = result.pos
  }
  return at
}

/** Removes the block at `at`, keeping the blocks nested in it. */
function removeBlock(tr: Transaction, at: number) {
  const node = tr.doc.nodeAt(at)!
  const nested = node.childCount > 1 ? node.lastChild!.content : Fragment.empty
  if (nested.size > 0) {
    tr.replaceWith(at, at + node.nodeSize, nested)
  } else {
    tr.deleteRange(at, at + node.nodeSize)
  }
}

/** A transaction that deletes what is between `from` and `to` but the blocks at `kept`, which stay as they are. */
function deleteAround(state: EditorState, from: number, to: number, kept: number[]): Transaction {
  const parts: [number, number][] = []
  let start = from
  for (const at of kept.sort((a, b) => a - b)) {
    if (at > start) {
      parts.push([start, at])
    }
    start = Math.max(start, at + state.doc.nodeAt(at)!.nodeSize)
  }
  if (to > start) {
    parts.push([start, to])
  }
  const tr = state.tr
  parts.reverse().forEach(([a, b]) => tr.delete(a, b))
  return tr
}

/**
 * `fragment` with each page block that does not move as a paragraph that links to its sub-page, or an empty one when
 * the clipboard does not say where the sub-page is.
 */
function linked(fragment: Fragment, moves: (subPage: string) => boolean, links: ReadonlyMap<string, Link>): Fragment {
  const nodes: Node[] = []
  fragment.forEach((node) => {
    const { schema } = node.type
    if (node.type.name !== 'pageBlock') {
      nodes.push(node.isLeaf ? node : node.copy(linked(node.content, moves, links)))
      return
    }
    const subPage = String(node.attrs['subPage'])
    const link = links.get(subPage)
    if (moves(subPage)) {
      nodes.push(node)
    } else if (link === undefined) {
      nodes.push(schema.nodes['paragraph']!.create())
    } else {
      nodes.push(schema.nodes['paragraph']!.create(null, schema.text(link.title, [schema.marks['link']!.create({ href: link.url })])))
    }
  })
  return Fragment.from(nodes)
}
