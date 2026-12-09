import '@blocknote/ariakit/style.css'
import { filterSuggestionItems, insertOrUpdateBlockForSlashMenu } from '@blocknote/core'
import { BlockNoteView } from '@blocknote/ariakit'
import { SuggestionMenuController, getDefaultReactSlashMenuItems, useCreateBlockNote, type DefaultReactSuggestionItem } from '@blocknote/react'
import type { Operation, Replica, ReplicaId } from '@gotion/crdt'
import { FileText } from 'lucide-react'
import { useEffect, useRef } from 'react'
import type { PageTree } from '../pageTree'
import type { Session } from '../session'
import { Adapter, editorBlocks, track, type Editor } from './adapter'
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
// the replica, so a page that starts again from a snapshot gets a new editor
export function Editor({ editable, session, pageTree }: { editable: boolean; session: SessionPage; pageTree?: PageTree }) {
  const { replica, number, attach, opens } = session
  const editor = useCreateBlockNote({ schema, extensions, initialContent: editorBlocks(replica.blocks()) })
  const frame = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const adapter = new Adapter(replica, number)
    const attached = attach({ receive: (operations, done) => adapter.receive(editor, operations, done), withdraw: (operations) => adapter.withdraw(editor, operations) })
    const timed = timedInput(frame.current!, attached.submit)
    const stop = track(editor, adapter, timed.submit)
    return () => {
      timed.stop()
      stop()
      attached.detach()
    }
  }, [editor, replica, number, attach])
  // The frame is no box of its own: it only hears the input of the user
  return (
    <div ref={frame} style={{ display: 'contents' }}>
      <SubPageOpens value={opens}>
        <SubPageTree value={pageTree}>
          <BlockNoteView editor={editor} editable={editable} slashMenu={false} theme="light">
            <SuggestionMenuController triggerCharacter="/" getItems={async (query) => filterSuggestionItems(slashMenuItems(editor), query)} />
          </BlockNoteView>
        </SubPageTree>
      </SubPageOpens>
    </div>
  )
}
