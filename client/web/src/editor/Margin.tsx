import type { Id } from '@gotion/crdt'
import { useEditorChange } from '@blocknote/react'
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import type { Editor } from './adapter'

/** Something shown in the margin of the page next to a block of its replica, such as its comments. */
export type MarginItem = { key: string; block: Id; node: ReactNode }

const GAP = 8

// The items at the right of the page, each starting at the height of its block and going down, pushed below the
// item above when they would overlap; an item whose block the editor does not show is hidden
export function Margin({ editor, editorIdOf, items }: { editor: Editor; editorIdOf: (block: Id) => string; items: MarginItem[] }) {
  const column = useRef<HTMLDivElement>(null)
  // Written to the cards themselves rather than kept in state, since it reads the layout they make
  const place = () => {
    const host = column.current
    if (!host) return
    const base = host.getBoundingClientRect().top
    const cards = (host.children as HTMLCollectionOf<HTMLElement>)
    const wanted = items.flatMap((item, i) => {
      const card = cards[i]
      const block = editor.domElement?.querySelector(`.bn-block-outer[data-id="${editorIdOf(item.block)}"]`)
      if (card) card.hidden = !block
      return card && block ? [{ card, top: block.getBoundingClientRect().top - base }] : []
    })
    let bottom = -Infinity
    for (const { card, top } of wanted.toSorted((a, b) => a.top - b.top)) {
      const at = Math.round(Math.max(top, bottom + GAP))
      card.style.top = `${at}px`
      bottom = at + card.offsetHeight
    }
  }
  const latest = useRef(place)
  useLayoutEffect(() => {
    latest.current = place
    place()
  })
  useEditorChange(place, editor)
  useEffect(() => {
    const placed = () => latest.current()
    const resized = new ResizeObserver(placed)
    for (const card of column.current?.children ?? []) resized.observe(card)
    window.addEventListener('resize', placed)
    return () => {
      resized.disconnect()
      window.removeEventListener('resize', placed)
    }
  }, [items.length])
  return (
    <div ref={column} className="margin">
      {items.map((item) => (
        <div key={item.key} className="margin-item">
          {item.node}
        </div>
      ))}
    </div>
  )
}
