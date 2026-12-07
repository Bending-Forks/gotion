import '@blocknote/ariakit/style.css'
import { filterSuggestionItems, insertOrUpdateBlockForSlashMenu, type BlockNoteEditor } from '@blocknote/core'
import { BlockNoteView } from '@blocknote/ariakit'
import { SuggestionMenuController, getDefaultReactSlashMenuItems, useCreateBlockNote, type DefaultReactSuggestionItem } from '@blocknote/react'
import type { Replica, ReplicaId } from '@gotion/crdt'
import { FileText } from 'lucide-react'
import { useEffect } from 'react'
import type { Session } from '../session'
import { Adapter, editorBlocks, track } from './adapter'
import { schema } from './schema'

type Editor = BlockNoteEditor<typeof schema.blockSchema, typeof schema.inlineContentSchema, typeof schema.styleSchema>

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

/** The page of a session: its replica with the number Editing gave it, and how the editor attaches to the session. */
export type SessionPage = { readonly replica: Replica; readonly number: ReplicaId; readonly attach: Session['attach'] }

// The content of a page (US-06, US-07); a Viewer reads it but cannot change it (US-04). With a session, the editor opens on the page
// its replica holds, sends the changes of the user to Editing through the adapter and shows those of the others; the page keys it by
// the replica, so a page that starts again from a snapshot gets a new editor (ADR-01)
export function Editor({ editable, session }: { editable: boolean; session?: SessionPage }) {
  // shortcut: without a session, as for the root page whose id the client does not know until Editing serves the page tree, the content lives only in this editor and is lost when the page closes
  const editor = useCreateBlockNote({ schema, ...(session && { initialContent: editorBlocks(session.replica.blocks()) }) })
  const { replica, number, attach } = session ?? {}
  useEffect(() => {
    if (replica === undefined || number === undefined || attach === undefined) {
      return
    }
    const adapter = new Adapter(replica, number)
    const attached = attach({ receive: (operations) => adapter.receive(editor, operations), withdraw: (operations) => adapter.withdraw(editor, operations) })
    const stop = track(editor, adapter, attached.submit)
    return () => {
      stop()
      attached.detach()
    }
  }, [editor, replica, number, attach])
  return (
    <BlockNoteView editor={editor} editable={editable} slashMenu={false} theme="light">
      <SuggestionMenuController triggerCharacter="/" getItems={async (query) => filterSuggestionItems(slashMenuItems(editor), query)} />
    </BlockNoteView>
  )
}
