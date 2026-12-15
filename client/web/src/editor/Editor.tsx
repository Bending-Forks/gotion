import '@blocknote/ariakit/style.css'
import './editor.css'
import { filterSuggestionItems, insertOrUpdateBlockForSlashMenu } from '@blocknote/core'
import { BlockNoteView } from '@blocknote/ariakit'
import { SideMenuExtension } from '@blocknote/core/extensions'
import { offset } from '@floating-ui/react'
import {
  DragHandleMenu,
  RemoveBlockItem,
  SideMenu,
  SideMenuController,
  SuggestionMenuController,
  getDefaultReactSlashMenuItems,
  useComponentsContext,
  useCreateBlockNote,
  useExtensionState,
  type DefaultReactSuggestionItem,
} from '@blocknote/react'
import { idKey, type Id, type Operation, type Replica, type ReplicaId } from '@gotion/crdt'
import { FileText, MessageSquare, Trash2 } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef } from 'react'
import type { PageTree } from '../pageTree'
import type { Session } from '../session'
import { Adapter, editorBlocks, track, type Editor } from './adapter'
import { CodeLanguage } from './CodeLanguage'
import { Margin, type MarginItem } from './Margin'
import { SubPageOpens, SubPageTree } from './PageBlock'
import { extensions, schema } from './schema'

// The items of the slash menu: the block types of the schema, without the emoji picker BlockNote adds, and a sub-page among the basic blocks (US-04, US-07)
export function slashMenuItems(editor: Editor): DefaultReactSuggestionItem[] {
  const items = getDefaultReactSlashMenuItems(editor).filter((item) => !('key' in item && item.key === 'emoji'))
  const codeBlock = items.findIndex((item) => 'key' in item && item.key === 'code_block')
  items.splice(codeBlock + 1, 0, {
    title: 'Page',
    subtext: 'A sub-page inside this page',
    group: items[codeBlock]?.group,
    icon: <FileText size={18} />,
    onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: 'pageBlock', props: { subPage: crypto.randomUUID() } }),
  })
  return items
}

/**
 * Takes to `submit` the operations of a change with the time of the character the user typed on `element` that made it,
 * if one did, on the clock of the session, so the session times its render and its ack from the keystroke. Any other
 * change, such as a paste, a deletion or a drag of a block, goes without a time, and so does a character that made no
 * change before the next frame.
 */
export function timedInput(
  element: HTMLElement,
  submit: (operations: Operation[], typedAt?: number) => void,
  { now = () => performance.now(), frame = (then: () => void) => requestAnimationFrame(then) } = {},
) {
  let typedAt: number | undefined
  const typed = (event: Event) => {
    if ((event as InputEvent).inputType !== 'insertText') {
      return
    }
    const at = now()
    typedAt = at
    frame(() => {
      if (typedAt === at) {
        typedAt = undefined
      }
    })
  }
  element.addEventListener('beforeinput', typed, true)
  return {
    submit: (operations: Operation[]) => {
      const at = typedAt
      typedAt = undefined
      submit(operations, at)
    },
    stop: () => element.removeEventListener('beforeinput', typed, true),
  }
}

/**
 * The page of a session: its replica with the number Editing gave it, how the editor attaches to the session, and
 * whether a page block may open its sub-page.
 */
export type SessionPage = { readonly replica: Replica; readonly number: ReplicaId; readonly attach: Session['attach']; readonly opens: Session['opens'] }

// The content of a page; a Viewer reads it but cannot change it. The editor opens on the page its replica holds,
// sends the changes of the user to Editing through the adapter and shows those of the others; the page keys it by
// the replica, so a page that starts again from a snapshot gets a new editor. `onComment` adds Comment to the menu of
// the drag handle of a block, next to Delete, and `margin` shows things at the right of the blocks they are on
export function Editor({
  editable,
  session,
  pageTree,
  onComment,
  margin = [],
}: {
  editable: boolean
  session: SessionPage
  pageTree?: PageTree
  onComment?: (block: Id) => void
  margin?: MarginItem[]
}) {
  const { replica, number, attach, opens } = session
  const editor = useCreateBlockNote({ schema, extensions, initialContent: editorBlocks(replica.blocks()) })
  const frame = useRef<HTMLDivElement>(null)
  const adapter = useRef<Adapter>(undefined)
  useEffect(() => {
    const current = new Adapter(replica, number)
    adapter.current = current
    const attached = attach({ receive: (operations, done) => current.receive(editor, operations, done), withdraw: (operations) => current.withdraw(editor, operations) })
    const timed = timedInput(frame.current!, attached.submit)
    const stop = track(editor, current, timed.submit)
    return () => {
      timed.stop()
      stop()
      attached.detach()
    }
  }, [editor, replica, number, attach])
  // A deleted page block deletes its sub-page, which then leaves the sidebar
  useEffect(
    () =>
      pageTree &&
      editor.onChange((_, { getChanges }) => {
        for (const change of getChanges()) {
          if (change.type === 'delete' && change.block.type === 'pageBlock') void pageTree.refreshUntilGone(change.block.props.subPage)
        }
      }),
    [editor, pageTree],
  )
  // The frame is no box of its own: it only hears the input of the user
  return (
    <div ref={frame} style={{ display: 'contents' }}>
      <SubPageOpens value={opens}>
        <SubPageTree value={pageTree}>
          <BlockNoteView editor={editor} editable={editable} slashMenu={false} sideMenu={false}>
            <SideMenuController
              floatingUIOptions={{ useFloatingOptions: { middleware: [firstLine] } }}
              sideMenu={(props) => (
                <SideMenu
                  {...props}
                  dragHandleMenu={() => (
                    <DragHandleMenu>
                      <Chosen editor={editor} />
                      <RemoveBlockItem>
                        <Trash2 aria-hidden size={15} /> Delete
                      </RemoveBlockItem>
                      {onComment && (
                        <CommentItem
                          onComment={(id) => {
                            const block = adapter.current?.blockOf(id)
                            if (block) onComment(block)
                          }}
                        />
                      )}
                    </DragHandleMenu>
                  )}
                />
              )}
            />
            <SuggestionMenuController triggerCharacter="/" getItems={async (query) => filterSuggestionItems(slashMenuItems(editor), query)} />
          </BlockNoteView>
          <CodeLanguage editor={editor} editable={editable} />
          {margin.length > 0 && <Margin editor={editor} editorIdOf={(block) => adapter.current?.editorIdOf(block) ?? idKey(block)} items={margin} />}
        </SubPageTree>
      </SubPageOpens>
    </div>
  )
}

// The buttons beside a block on the middle of its first line, whatever its type: BlockNote moves them by its own sizes
// of the headings, not those of editor.css
const firstLine = offset(({ elements, rects }) => {
  const text = elements.reference instanceof Element ? elements.reference.querySelector('.bn-inline-content') : null
  if (!text) return 0
  const line = parseFloat(getComputedStyle(text).lineHeight)
  const top = text.getBoundingClientRect().top - (elements.reference as Element).getBoundingClientRect().top
  return { crossAxis: Math.round(top + line / 2 - rects.floating.height / 2) }
})

// While the menu of its drag handle is open, the block is tinted, as Notion does: an overlay beside the editor, since
// ProseMirror redraws a block whose attributes change
function Chosen({ editor }: { editor: Editor }) {
  const id = useExtensionState(SideMenuExtension, { selector: (state) => state?.block?.id })
  useLayoutEffect(() => {
    const container = editor.domElement?.parentElement
    const block = id && editor.domElement?.querySelector(`.bn-block-outer[data-id="${id}"]`)
    if (!container || !block) return
    const tint = document.createElement('div')
    tint.className = 'chosen-block'
    const place = () => {
      const outer = container.getBoundingClientRect()
      const rect = block.getBoundingClientRect()
      Object.assign(tint.style, { top: `${rect.top - outer.top}px`, left: `${rect.left - outer.left}px`, width: `${rect.width}px`, height: `${rect.height}px` })
    }
    place()
    container.append(tint)
    const observer = new ResizeObserver(place)
    observer.observe(block)
    return () => {
      observer.disconnect()
      tint.remove()
    }
  }, [editor, id])
  return null
}

// Comment in the menu of the drag handle, on the block of the handle
function CommentItem({ onComment }: { onComment: (id: string) => void }) {
  const Components = useComponentsContext()!
  const block = useExtensionState(SideMenuExtension, { selector: (state) => state?.block })
  if (block === undefined) return null
  return (
    <Components.Generic.Menu.Item className="bn-menu-item" onClick={() => onComment(block.id)}>
      <MessageSquare aria-hidden size={15} /> Comment
    </Components.Generic.Menu.Item>
  )
}
