import { useEffect, useRef, useState } from 'react'
import { Link, NavLink, useLocation, useNavigation } from 'react-router'
import { Button } from '@base-ui/react/button'
import { Collapsible } from '@base-ui/react/collapsible'
import { Check, ChevronRight, ChevronsUpDown, Inbox, LoaderCircle, Menu, PanelLeftClose, PanelLeftOpen, Settings, UserRound, X } from 'lucide-react'
import type { DirectoryEntry } from '../api/types'
import { CreateWorkspace } from '../routes/Directory'
import { Invitations, Notifications, type Notification } from './Inbox'
import { call } from '../api/client'
import type { PageNode } from '../pageTree'
import { PageIcon } from './PageIcon'
import { useMe } from '../profiles'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'
import { User } from './User'

type Props = { workspaces: DirectoryEntry[]; current: DirectoryEntry; root: PageNode | undefined }

// The workspace switcher (US-02), the inbox (US-10) with the count of unread notifications, the settings and members (US-03), the profile of the user and the page tree (US-04)
export function Sidebar({ workspaces, current, root }: Props) {
  const { key } = useLocation()
  const me = useMe()
  const { location } = useNavigation()
  const opening = workspaces.find((w) => location?.pathname === `/workspaces/${w.workspaceId}`)
  const [collapsed, setCollapsed] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [mobile, setMobile] = useState<string>()
  const [inbox, setInbox] = useState<string>()
  const showInbox = inbox === key
  const trigger = useRef<HTMLButtonElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const [unread, setUnread] = useState(0)
  function closeInbox() {
    setInbox(undefined)
    trigger.current?.focus()
  }

  useEffect(() => {
    if (!showInbox) return
    close.current?.focus()
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) closeInbox()
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [showInbox])

  // The count is read at each navigation, when the inbox closes and every 15 s, since nothing pushes notifications to the client;
  // while the inbox is open, it keeps the count
  useEffect(() => {
    if (showInbox) return
    let active = true
    // The count is a hint: when it cannot be read, the button shows none and the inbox tells the error
    const read = () =>
      call<{ notifications: Notification[] }>('GET', '/v1/notifications')
        .then(({ notifications }) => active && setUnread(notifications.filter((n) => !n.read).length))
        .catch(() => {})
    void read()
    const timer = setInterval(read, 15_000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [key, showInbox])

  return (
    <>
      <nav className="sidebar" aria-label="Workspace" data-collapsed={collapsed} data-mobile={mobile === key}>
        <div className="sidebar-head">
          <Button className="nav-toggle" aria-label="Workspace navigation" aria-expanded={mobile === key}
            onClick={() => setMobile(mobile === key ? undefined : key)}>
            {mobile === key ? <X size={18} /> : <Menu size={18} />}
          </Button>
          <Popover open={switching} onOpenChange={setSwitching}>
            <PopoverTrigger className="switcher" title="Switch workspace" aria-busy={!!opening}>
              <span className="workspace-mark" aria-hidden>
                {opening ? <LoaderCircle size={17} /> : <img src="/gotion.png" alt="" width={29} height={29} />}
              </span>
              <span className="grow">{opening?.name ?? current.name}</span>
              <ChevronsUpDown aria-hidden size={15} />
            </PopoverTrigger>
            <PopoverContent key={current.workspaceId} id="workspaces">
              <h2>Workspaces</h2>
              <ul>
                {workspaces.map((w) => (
                  <li key={w.workspaceId}>
                    <Link to={`/workspaces/${w.workspaceId}`} onClick={() => setSwitching(false)}>
                      <span className="grow">{w.name}</span> <span className="muted">{w.role}</span>
                      {w.workspaceId === current.workspaceId && <Check aria-label="Open" size={15} />}
                    </Link>
                  </li>
                ))}
              </ul>
              <CreateWorkspace />
            </PopoverContent>
          </Popover>
        </div>
        <Button ref={trigger} title="Inbox" aria-label={unread ? `Inbox, ${unread} unread` : 'Inbox'} aria-expanded={showInbox}
          aria-controls={showInbox ? 'inbox' : undefined} onClick={() => setInbox(showInbox ? undefined : key)}>
          <Inbox aria-hidden size={17} /> <span className="grow">Inbox</span>
          {unread > 0 && <span key={unread} className="badge" aria-hidden>{unread}</span>}
        </Button>
        <NavLink to="settings" title="Settings" aria-label="Settings">
          <Settings aria-hidden size={17} /> <span>Settings</span>
        </NavLink>
        <section className="pages">
          <h2>Pages</h2>
          {root && (
            <ul className="page-tree">
              <li className="home">
                <PageLink page={root} to="." />
              </li>
              {root.children.map((page) => <PageItem key={page.pageId} page={page} />)}
              {!root.children.length && <li className="pages-empty">Add a page with /Page in the editor</li>}
            </ul>
          )}
        </section>
        <div className="profile">
          <Button className="collapse-toggle" aria-expanded={!collapsed}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            onClick={() => setCollapsed(!collapsed)}>
            {collapsed ? <PanelLeftOpen aria-hidden size={17} /> : <PanelLeftClose aria-hidden size={17} />}
          </Button>
          <NavLink to="profile" aria-label="Profile">
            {me ? <User userId={me} /> : <span className="user"><span className="avatar"><UserRound aria-hidden size={14} /></span></span>}
            <span className="muted">{current.role}</span>
          </NavLink>
        </div>
      </nav>
      {showInbox && (
        <aside id="inbox" aria-label="Inbox">
          <header className="actions">
            <Inbox aria-hidden size={17} />
            <h2 className="grow">Inbox</h2>
            <Button ref={close} aria-label="Close inbox" onClick={closeInbox}><X size={18} /></Button>
          </header>
          <Invitations />
          <Notifications onUnread={setUnread} />
        </aside>
      )}
    </>
  )
}

// The one root page opens with its workspace, as its home: its sub-pages follow it at the top level of the tree
function PageLink({ page, to }: { page: PageNode; to: string }) {
  return (
    <NavLink title={page.title || 'Untitled'} to={to} end>
      <PageIcon icon={page.icon} size={17} /> <span className="grow">{page.title || 'Untitled'}</span>
    </NavLink>
  )
}

// Every row keeps the place of the chevron, so the icons line up whether a page has sub-pages or not
function PageItem({ page }: { page: PageNode }) {
  const link = <PageLink page={page} to={`pages/${page.pageId}`} />
  if (!page.children.length) {
    return (
      <li>
        <div className="page-row"><span className="twisty" />{link}</div>
      </li>
    )
  }
  return (
    <li>
      <Collapsible.Root defaultOpen>
        <div className="page-row">
          <Collapsible.Trigger className="twisty" aria-label={`Sub-pages of ${page.title || 'Untitled'}`}><ChevronRight aria-hidden size={14} /></Collapsible.Trigger>
          {link}
        </div>
        <Collapsible.Panel render={<ul className="page-tree" />}>
          {page.children.map((child) => <PageItem key={child.pageId} page={child} />)}
        </Collapsible.Panel>
      </Collapsible.Root>
    </li>
  )
}
