import { createReactBlockSpec } from '@blocknote/react'
import { createContext, useContext, useSyncExternalStore } from 'react'
import { Link, useParams } from 'react-router'
import { PageIcon } from '../components/PageIcon'
import type { PageTree } from '../pageTree'

/**
 * Whether the page block of a sub-page may open it, which the session of the page tells; outside an editor, as when
 * BlockNote renders a block to copy it, none opens.
 */
export const SubPageOpens = createContext<(subPage: string) => boolean>(() => false)

/**
 * The page tree of the workspace, from which each page block reads the title, icon and cover of its sub-page; outside
 * an editor, as when BlockNote renders a block to copy it, there is none and the block shows Untitled.
 */
export const SubPageTree = createContext<PageTree | undefined>(undefined)

// The block that stands for a sub-page, and holds nothing but it
export const pageBlock = createReactBlockSpec(
  { type: 'pageBlock', propSchema: { subPage: { default: '' } }, content: 'none' },
  { render: ({ block }) => <PageLink pageId={block.props.subPage} /> },
)

const noopSubscribe = () => () => {}

// Opened before Editing has created the sub-page, or after another collaborator deleted its page block, the sub-page
// would close its session with 4403, so the link opens it only when the session says it may; a link opened in another
// tab skips the check, and that tab leaves the sub-page on its 4403
function PageLink({ pageId }: { pageId: string }) {
  const { workspaceId } = useParams()
  const opens = useContext(SubPageOpens)
  const tree = useContext(SubPageTree)
  const page = useSyncExternalStore(tree?.subscribe ?? noopSubscribe, () => tree?.page(pageId))
  return (
    <Link
      className="page-block"
      to={`/workspaces/${workspaceId}/pages/${pageId}`}
      contentEditable={false}
      onClick={(event) => opens(pageId) || event.preventDefault()}
    >
      {page?.cover && (
        <img
          key={page.cover}
          className="page-block-cover"
          src={page.cover}
          alt=""
          referrerPolicy="no-referrer"
          onError={(e) => {
            e.currentTarget.hidden = true
          }}
        />
      )}
      <span className="page-block-title">
        <PageIcon icon={page?.icon} size={18} /> {page?.title || 'Untitled'}
      </span>
    </Link>
  )
}
