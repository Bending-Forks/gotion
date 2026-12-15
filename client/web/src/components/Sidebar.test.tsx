// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { createRoutesStub } from 'react-router'
import { afterEach, expect, test, vi } from 'vitest'
import type { PageNode } from '../pageTree'
import { requests, stubFetch } from '../testing'
import { Sidebar } from './Sidebar'

afterEach(cleanup)

const research = { workspaceId: 'w1', name: 'Research', role: 'Admin' as const, main: true }
const teaching = { workspaceId: 'w2', name: 'Teaching', role: 'Viewer' as const, main: false }
const root: PageNode = {
  pageId: 'p0',
  title: '',
  children: [{ pageId: 'p1', title: 'Experiments', icon: 'FlaskConical', children: [{ pageId: 'p2', title: 'Trial 1', children: [] }] }],
}

function sidebar() {
  const Stub = createRoutesStub([
    { path: '/workspaces/:workspaceId', Component: () => <Sidebar workspaces={[research, teaching]} current={research} root={root} /> },
  ])
  render(<Stub initialEntries={['/workspaces/w1']} />)
}

test('the page tree links each page from the root page down (US-04)', () => {
  sidebar()
  const tree = within(document.querySelector('.page-tree') as HTMLElement)
  const links = tree.getAllByRole('link').map((a) => [a.textContent?.trim(), a.getAttribute('href')])
  expect(links).toEqual([
    ['Untitled', '/workspaces/w1'],
    ['Experiments', '/workspaces/w1/pages/p1'],
    ['Trial 1', '/workspaces/w1/pages/p2'],
  ])
})

test('the switcher lists every workspace with the role of the user, and marks the open one (US-02)', () => {
  sidebar()
  const menu = within(document.getElementById('workspaces')!)
  const items = menu.getAllByRole('link', { hidden: true }).map((a) => [a.textContent, a.getAttribute('href')])
  expect(items).toEqual([
    ['Research Admin', '/workspaces/w1'],
    ['Teaching Viewer', '/workspaces/w2'],
  ])
  expect(menu.getByLabelText('Open', { selector: 'svg' })).toBeTruthy()
})

test('the sidebar collapses and the inbox opens beside the page tree and closes on Escape', async () => {
  stubFetch(200, { notifications: [], invitations: [] })
  sidebar()
  fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
  fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }))
  const inbox = screen.getByRole('button', { name: 'Inbox' })
  fireEvent.click(inbox)
  expect(inbox.getAttribute('aria-expanded')).toBe('true')
  const panel = screen.getByRole('complementary', { name: 'Inbox' })
  expect(await within(panel).findByText('No notifications')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Trial 1' })).toBeTruthy()
  fireEvent.keyDown(panel, { key: 'Escape' })
  expect(inbox.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(inbox)
})

// The notifications of the user, and the profile of Alice for any other read
function stubInbox(notifications: unknown[]) {
  const fetch = vi.fn(async (path: string, _init?: RequestInit) =>
    Response.json(path === '/v1/notifications'
      ? { notifications }
      : { userId: 'a11ce000-0000-4000-8000-000000000001', email: 'alice@example.com', firstName: 'Alice', lastName: '' }),
  )
  vi.stubGlobal('fetch', fetch)
  return fetch
}

test('the sidebar links the profile of the signed-in user, by their name', async () => {
  const fetch = stubInbox([])
  sidebar()
  expect((await screen.findByText('Alice')).closest('a')?.getAttribute('href')).toBe('/workspaces/w1/profile')
  expect(requests(fetch).sort()).toEqual(['GET /v1/notifications', 'GET /v1/users/me'])
})

test('the inbox button reads the count again by itself, with the inbox closed (US-10)', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    const mention = { from: 'a11ce000-0000-4000-8000-000000000001', workspaceId: 'w1', subject: 'mention', pageId: 'p1' }
    const fetch = stubInbox([])
    sidebar()
    await screen.findByRole('button', { name: 'Inbox' })
    fetch.mockImplementation(async (path: string) =>
      Response.json(path === '/v1/notifications' ? { notifications: [{ notificationId: 'n1', read: false, ...mention }] } : {}),
    )
    await vi.advanceTimersByTimeAsync(15_000)
    await screen.findByRole('button', { name: 'Inbox, 1 unread' })
  } finally {
    vi.useRealTimers()
  }
})

test('the inbox button counts the unread notifications, and a notification marked read leaves the count (US-10)', async () => {
  const mention = { from: 'a11ce000-0000-4000-8000-000000000001', workspaceId: 'w1', subject: 'mention', pageId: 'p1' }
  const fetch = stubInbox([
    { notificationId: 'n1', read: false, ...mention },
    { notificationId: 'n2', read: false, ...mention },
    { notificationId: 'n3', read: true, ...mention },
  ])
  sidebar()
  const inbox = await screen.findByRole('button', { name: 'Inbox, 2 unread' })
  expect(inbox.querySelector('.badge')?.textContent).toBe('2')
  fireEvent.click(inbox)
  const [first] = await screen.findAllByRole('button', { name: 'Mark as read' })
  fireEvent.click(first!)
  await screen.findByRole('button', { name: 'Inbox, 1 unread' })
  expect(requests(fetch)).toContain('POST /v1/notifications/n1/read')
})
