// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { createRoutesStub } from 'react-router'
import { afterEach, expect, test } from 'vitest'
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

test('the sidebar links the profile of the signed-in user, by their name', async () => {
  const fetch = stubFetch(200, { userId: 'a11ce000-0000-4000-8000-000000000001', email: 'alice@example.com', firstName: 'Alice', lastName: '' })
  sidebar()
  expect((await screen.findByText('Alice')).closest('a')?.getAttribute('href')).toBe('/workspaces/w1/profile')
  expect(requests(fetch)).toEqual(['GET /v1/users/me'])
})
