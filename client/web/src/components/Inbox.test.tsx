// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, expect, test, vi } from 'vitest'
import { stubFetch, requests } from '../testing'
import { Inbox, Invitations, Notifications, type Notification } from './Inbox'

// The names of the users have tests of their own: here each one is the start of their id, and none is read
vi.mock('../profiles', () => ({ useUserNames: () => (userId: string) => userId.slice(0, 8), useMe: () => undefined, showProfile: () => {} }))

afterEach(cleanup)

const alice = 'a11ce000-0000-4000-8000-000000000001'
const invitation: Notification = { notificationId: 'n1', read: false, from: alice, workspaceId: 'w1', subject: 'invitation' }
const mention: Notification = { notificationId: 'n2', read: true, from: alice, workspaceId: 'w1', subject: 'mention', pageId: 'p1' }

const inbox = (props: Parameters<typeof Inbox>[0]) =>
  render(
    <MemoryRouter>
      <Inbox {...props} />
    </MemoryRouter>,
  )

test('an empty inbox says so', () => {
  inbox({ notifications: [] })
  expect(screen.getByText('No notifications')).toBeTruthy()
})

const pending = { inviteeId: alice, workspaceId: 'w2', name: 'Lab', role: 'Viewer' }

test.each(['accept', 'decline'])('a pending invitation can be answered with %s before any membership exists', async (answer) => {
  const fetch = stubFetch(204).mockResolvedValueOnce(Response.json({ workspaces: [], invitations: [pending] }))
  render(
    <MemoryRouter>
      <Routes>
        <Route path="/" element={<Invitations />} />
        <Route path="/workspaces/w2" element={<p>Inside Lab</p>} />
      </Routes>
    </MemoryRouter>,
  )
  await screen.findByText('Lab')
  expect(screen.getByText('Viewer')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: new RegExp(answer, 'i') }))
  if (answer === 'accept') await screen.findByText('Inside Lab')
  else await vi.waitFor(() => expect(screen.queryByText('Lab')).toBeNull())
  expect(requests(fetch)).toEqual(['GET /v1/directory', `POST /v1/workspaces/w2/invitations/${alice}/${answer}`])
})

test('a stale invitation disappears without opening the workspace', async () => {
  stubFetch(404, { status: 404, title: 'No invitation' }).mockResolvedValueOnce(Response.json({ workspaces: [], invitations: [pending] }))
  render(
    <MemoryRouter>
      <Invitations />
    </MemoryRouter>,
  )
  fireEvent.click(await screen.findByText('Accept'))
  await screen.findByRole('alert')
  expect(screen.queryByText('Accept')).toBeNull()
})

test('a mention links to the page of its comment', () => {
  inbox({ notifications: [mention] })
  expect(screen.getByRole('link', { name: 'comment' }).getAttribute('href')).toBe('/workspaces/w1/pages/p1')
  expect(screen.queryByRole('button')).toBeNull()
})

test('the inbox loads notifications and marks them read', async () => {
  const fetch = stubFetch(204).mockResolvedValueOnce(Response.json({ notifications: [invitation] }))
  render(
    <MemoryRouter>
      <Notifications />
    </MemoryRouter>,
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Mark as read' }))
  await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Mark as read' })).toBeNull())
  expect(requests(fetch)).toEqual(['GET /v1/notifications', 'POST /v1/notifications/n1/read'])
})

test('the open inbox reads the notifications again by itself, and keeps one marked read while an older read answers', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    const fetch = stubFetch(204).mockResolvedValueOnce(Response.json({ notifications: [invitation] }))
    render(
      <MemoryRouter>
        <Notifications />
      </MemoryRouter>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Mark as read' }))
    await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Mark as read' })).toBeNull())
    fetch.mockResolvedValueOnce(Response.json({ notifications: [invitation, { ...mention, read: false }] }))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(await screen.findByRole('link', { name: 'comment' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Mark as read' })).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})
