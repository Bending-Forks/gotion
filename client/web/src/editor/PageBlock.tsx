import { createReactBlockSpec } from '@blocknote/react'
import { FileText } from 'lucide-react'
import { createContext, useContext } from 'react'
import { Link, useParams } from 'react-router'

/**
 * Whether the page block of a sub-page may open it, which the session of the page tells; outside an editor, as when
 * BlockNote renders a block to copy it, none opens.
 */
export const SubPageOpens = createContext<(subPage: string) => boolean>(() => false)

// The block that stands for a sub-page, and holds nothing but it (US-04)
export const pageBlock = createReactBlockSpec(
  { type: 'pageBlock', propSchema: { subPage: { default: '' } }, content: 'none' },
  { render: ({ block }) => <PageLink pageId={block.props.subPage} /> },
)

// shortcut: shows every sub-page as Untitled; show its title and icon from the page tree
// Opened before Editing has created the sub-page, or after another collaborator deleted its page block, the sub-page
// would close its session with 4403, so the link opens it only when the session says it may; a link opened in another
// tab skips the check, and that tab leaves the sub-page on its 4403
function PageLink({ pageId }: { pageId: string }) {
  const { workspaceId } = useParams()
  const opens = useContext(SubPageOpens)
  return (
    <Link
      className="page-block"
      to={`/workspaces/${workspaceId}/pages/${pageId}`}
      contentEditable={false}
      onClick={(event) => opens(pageId) || event.preventDefault()}
    >
      <FileText aria-hidden size={18} /> Untitled
    </Link>
  )
}
