// @vitest-environment jsdom
import { CLOSE_CODES, encodeServerMessage, PROTOCOL_VERSION as version, type ServerMessage } from '@gotion/crdt'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { createRoutesStub, Link, Outlet, useParams } from 'react-router'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { requests, stubFetch } from '../testing'
import { Page } from './Page'
import { Workspace } from './Workspace'

/** The WebSocket of the browser, driven by the test. */
class FakeSocket {
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  readonly url: string

  constructor(url: string) {
    this.url = url
    sockets.push(this)
  }

  send() {}
  close() {}

  receive(message: ServerMessage) {
    act(() => this.onmessage?.({ data: encodeServerMessage(message) }))
  }

  drop(code = 1006) {
    act(() => this.onclose?.({ code }))
  }
}

let sockets: FakeSocket[]

beforeEach(() => {
  sockets = []
  vi.stubGlobal('WebSocket', FakeSocket)
})
afterEach(() => {
  cleanup()
  sessionStorage.clear()
})

const research = { workspaceId: 'w1', name: 'Research', role: 'Editor' as const, main: true }
const teaching = { workspaceId: 'w2', name: 'Teaching', role: 'Viewer' as const, main: false }
const alice = 'a11ce000-0000-4000-8000-000000000001'
const bob = 'b0b00000-0000-4000-8000-000000000002'

/** Opens page p1 of Research; the loader of Teaching waits for `teachingLoaded`. */
function open(teachingLoaded: Promise<unknown> = Promise.resolve()) {
  const Root = () => <p>Root page of {useParams().workspaceId}</p>
  const Stub = createRoutesStub([
    {
      id: 'workspace',
      path: '/workspaces/:workspaceId',
      loader: async ({ params }) => {
        if (params.workspaceId === 'w2') {
          await teachingLoaded
        }
        return { workspaces: [research, teaching], current: params.workspaceId === 'w2' ? teaching : research }
      },
      Component: () => (
        <>
          <Link to="/workspaces/w1/pages/p2">Another page</Link>
          <Link to="/workspaces/w2">Teaching</Link>
          <Outlet />
        </>
      ),
      children: [
        { index: true, Component: Root },
        { path: 'pages/:pageId', Component: Page },
      ],
    },
  ])
  render(<Stub initialEntries={['/workspaces/w1/pages/p1']} />)
}

/** The socket of the page, once it opened, and joined to a page that holds one block with "Hello". */
async function joined() {
  await waitFor(() => expect(sockets).toHaveLength(1))
  const socket = sockets[0]!
  act(() => socket.onopen?.())
  socket.receive({
    type: 'sessionJoined',
    replica: 2,
    seq: 2,
    snapshot: {
      operations: [
        { type: 'insertBlock', version, id: { replica: 1, counter: 1 }, at: { parent: null, side: 'right' }, place: { parent: null, key: 'a0' }, content: { type: 'text' } },
        { type: 'insertText', version, id: { replica: 1, counter: 2 }, at: { parent: { replica: 1, counter: 1 }, side: 'right' }, text: 'Hello' },
      ],
    },
  })
  return socket
}

const collaborators = () => within(screen.getByRole('list', { name: 'Connected collaborators' })).queryAllByRole('listitem').map((item) => item.textContent)
const editable = () => document.querySelector('.bn-editor')?.getAttribute('contenteditable')

test('the page joins its session on the gateway, and shows the page of the snapshot in an editor the user can write in', async () => {
  open()
  const socket = await joined()
  expect(socket.url).toBe(`ws://${location.host}/v1/pages/p1/session`)
  await screen.findByText('Hello')
  expect(editable()).toBe('true')
})

test('the collaborators are the users of the last Presence, the one who left included no longer', async () => {
  open()
  const socket = await joined()
  socket.receive({ type: 'presence', collaborators: [alice, bob] })
  expect(collaborators()).toEqual(['Aa11ce000', 'Bb0b00000'])
  socket.receive({ type: 'presence', collaborators: [alice] })
  expect(collaborators()).toEqual(['Aa11ce000'])
})

test('the page is read-only, with a notice, while it waits to join again', async () => {
  open()
  const socket = await joined()
  await screen.findByText('Hello')
  socket.drop()
  expect(screen.getByRole('status').textContent).toMatch(/read-only/)
  expect(editable()).toBe('false')
})

test('a page the user may no longer read opens the first workspace of the directory when the user lost the workspace', async () => {
  const fetch = stubFetch(200, { workspaces: [teaching] })
  open()
  const socket = await joined()
  socket.drop(CLOSE_CODES.forbidden)
  await screen.findByText('Root page of w2')
  // The measures of the page may leave too, as it closes
  expect(requests(fetch).filter((request) => !request.endsWith('/measures'))).toEqual(['GET /v1/directory'])
})

test('a page the user may no longer read leaves for the root page of its workspace when the user is still in it', async () => {
  stubFetch(200, { workspaces: [research, teaching] })
  open()
  const socket = await joined()
  socket.drop(CLOSE_CODES.forbidden)
  await screen.findByText('Root page of w1')
})

test('a page left while it looks for where to go after a 4403 stays where the user went', async () => {
  let answer: (response: Response) => void = () => {}
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))))
  open()
  const socket = await joined()
  socket.drop(CLOSE_CODES.forbidden)
  act(() => screen.getByRole('link', { name: 'Another page' }).click())
  await waitFor(() => expect(sockets).toHaveLength(2))

  await act(async () => answer(Response.json({ workspaces: [teaching] })))
  expect(sockets[1]!.url).toMatch(/pages\/p2\/session$/)
  expect(screen.queryByText('Root page of w2')).toBeNull()
})

test('after a reload because Editing did not understand the client, the page reloads again only once Editing answered a ping', async () => {
  sessionStorage.setItem('gotion-session-reloaded', 'malformed')
  open()
  const socket = await joined()
  // An Editing that joins and then refuses the ping, as an older one does, does not make the page reload in a loop
  expect(sessionStorage.getItem('gotion-session-reloaded')).toBe('malformed')
  socket.receive({ type: 'pong' })
  expect(sessionStorage.getItem('gotion-session-reloaded')).toBeNull()
})

test('a workspace the user opens while the page looks for where to go after a 4403 opens, even while its loader still runs', async () => {
  let answer: (response: Response) => void = () => {}
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))))
  let loaded: () => void = () => {}
  open(new Promise<void>((resolve) => (loaded = resolve)))
  const socket = await joined()
  socket.drop(CLOSE_CODES.forbidden)
  act(() => screen.getByRole('link', { name: 'Teaching' }).click())

  await act(async () => answer(Response.json({ workspaces: [research, teaching] })))
  await act(async () => loaded())
  await screen.findByText('Root page of w2')
  expect(screen.queryByText('Root page of w1')).toBeNull()
})

const rootPage = 'f00d0000-0000-4000-8000-000000000000'
const subPage = 'cafe0000-0000-4000-8000-000000000001'
const tree = { pages: [{ pageId: subPage, parentId: rootPage, title: 'Experiments' }, { pageId: rootPage, title: '' }] }

const archive = { workspaceId: 'w3', name: 'Archive', role: 'Editor' as const, main: false }

/** Opens `path` in the layout of the workspace Research, which reads its page tree; the loader of Teaching waits for `teachingLoaded`. */
function openWorkspace(path = '/workspaces/w1', teachingLoaded: Promise<unknown> = Promise.resolve()) {
  const Stub = createRoutesStub([
    {
      id: 'workspace',
      path: '/workspaces/:workspaceId',
      loader: async ({ params }) => {
        if (params.workspaceId === 'w2') {
          await teachingLoaded
        }
        return { workspaces: [research, teaching, archive], current: [research, teaching, archive].find((w) => w.workspaceId === params.workspaceId)! }
      },
      Component: Workspace,
      children: [
        { index: true, Component: Page },
        { path: 'pages/:pageId', Component: Page },
      ],
    },
  ])
  render(<Stub initialEntries={[path]} />)
}

const pageTree = () => within(document.querySelector('.page-tree') as HTMLElement)

test('a workspace opens on its root page, which joins its session once the page tree gives its id, and the sidebar shows the tree', async () => {
  const fetch = stubFetch(200, tree)
  openWorkspace()
  const socket = await joined()
  expect(socket.url).toBe(`ws://${location.host}/v1/pages/${rootPage}/session`)
  await screen.findByText('Hello')
  expect(editable()).toBe('true')
  expect(pageTree().getAllByRole('link').map((a) => [a.textContent?.trim(), a.getAttribute('href')])).toEqual([
    ['Untitled', '/workspaces/w1'],
    ['Experiments', `/workspaces/w1/pages/${subPage}`],
  ])
  expect(requests(fetch)).toContain('GET /v1/workspaces/w1/pages')
})

test('opening a page reads the page tree again, while the page joins its session', async () => {
  const fetch = stubFetch(200, tree)
  openWorkspace()
  await joined()
  const reads = () => requests(fetch).filter((request) => request === 'GET /v1/workspaces/w1/pages').length
  await waitFor(() => expect(reads()).toBe(1))

  act(() => pageTree().getByRole('link', { name: 'Experiments' }).click())
  await waitFor(() => expect(sockets).toHaveLength(2))
  expect(sockets[1]!.url).toMatch(new RegExp(`pages/${subPage}/session$`))
  await waitFor(() => expect(reads()).toBe(2))

  // The page open already, opened again from the sidebar
  act(() => pageTree().getByRole('link', { name: 'Experiments' }).click())
  await waitFor(() => expect(reads()).toBe(3))
  expect(sockets).toHaveLength(2)
})

test('the way out of a workspace whose page tree answers 404 is dropped once the user opens another page of it', async () => {
  const directory = Promise.withResolvers<Response>()
  const directories = () => fetch.mock.calls.filter(([called]) => called === '/v1/directory').length
  const fetch = vi.fn(async (path: string, _init?: RequestInit) => {
    if (path === '/v1/directory') {
      return directories() === 1 ? directory.promise : Response.json({ workspaces: [research, archive] })
    }
    if (path.endsWith('/measures')) {
      return new Response(null, { status: 204 })
    }
    // Editing knows the user at first, then for a moment no longer
    return fetch.mock.calls.filter(([called]) => called === path).length === 1
      ? Response.json(tree)
      : Response.json({ title: 'Not Found', status: 404 }, { status: 404, headers: { 'Content-Type': 'application/problem+json' } })
  })
  vi.stubGlobal('fetch', fetch)
  openWorkspace()
  await joined()
  act(() => pageTree().getByRole('link', { name: 'Experiments' }).click())
  await waitFor(() => expect(directories()).toBe(1))

  act(() => pageTree().getByRole('link', { name: 'Untitled' }).click())
  // Research is not in this answer, which came before the user opened the root page: it would take them to Archive
  await act(async () => directory.resolve(Response.json({ workspaces: [archive] })))
  await act(() => new Promise((resolve) => setTimeout(resolve, 100)))
  expect(document.querySelector('.switcher')?.textContent).toBe('RResearch')
})

test('a workspace whose page tree has no root page yet asks again until it has one', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    const fetch = stubFetch(200, { pages: [] })
    openWorkspace()
    await waitFor(() => expect(requests(fetch)).toEqual(['GET /v1/workspaces/w1/pages']))
    expect(screen.getByRole('status').textContent).toBe('Opening the page…')
    expect(sockets).toHaveLength(0)
    // What the user would set meanwhile would be lost once the page has its id
    expect(screen.queryByRole('button', { name: 'Add icon' })).toBeNull()

    stubFetch(200, tree)
    await act(async () => vi.advanceTimersByTime(1000))
    await waitFor(() => expect(sockets).toHaveLength(1))
    expect(sockets[0]!.url).toMatch(new RegExp(`pages/${rootPage}/session$`))
  } finally {
    vi.useRealTimers()
  }
})

/** Session Joined on a page that holds the page block of `block`. */
test('a workspace whose page tree Editing no longer shows the user, since they left it, leaves for the first workspace of the directory', async () => {
  const fetch = vi.fn(async (path: string, _init?: RequestInit) =>
    path === '/v1/directory'
      ? Response.json({ workspaces: [teaching] })
      : Response.json({ title: 'Not Found', status: 404 }, { status: 404, headers: { 'Content-Type': 'application/problem+json' } }),
  )
  vi.stubGlobal('fetch', fetch)
  openWorkspace()
  await waitFor(() => expect(document.querySelector('.switcher')?.textContent).toBe('TTeaching'))
  expect(requests(fetch)).toContain('GET /v1/directory')
})

test('a workspace the user opens while the layout looks for where to go after a 404 of the page tree opens, even while its loader still runs', async () => {
  const directory = Promise.withResolvers<Response>()
  const fetch = vi.fn(async (path: string, _init?: RequestInit) => {
    if (path !== '/v1/directory') {
      return Response.json({ title: 'Not Found', status: 404 }, { status: 404, headers: { 'Content-Type': 'application/problem+json' } })
    }
    return fetch.mock.calls.filter(([called]) => called === '/v1/directory').length === 1 ? directory.promise : Response.json({ workspaces: [archive, teaching] })
  })
  vi.stubGlobal('fetch', fetch)
  const loaded = Promise.withResolvers<void>()
  openWorkspace('/workspaces/w1', loaded.promise)
  await waitFor(() => expect(requests(fetch)).toContain('GET /v1/directory'))

  act(() => screen.getByRole('link', { name: 'Teaching Viewer', hidden: true }).click())
  // Research is no longer in the directory: without the user, the layout would leave for Archive
  await act(async () => directory.resolve(Response.json({ workspaces: [archive, teaching] })))
  await act(async () => loaded.resolve())
  await waitFor(() => expect(document.querySelector('.switcher')?.textContent).toBe('TTeaching'))
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(document.querySelector('.switcher')?.textContent).toBe('TTeaching')
})

const withPageBlock = (block: string): ServerMessage => ({
  type: 'sessionJoined',
  replica: 2,
  seq: 1,
  snapshot: {
    operations: [
      { type: 'insertBlock', version, id: { replica: 1, counter: 1 }, at: { parent: null, side: 'right' }, place: { parent: null, key: 'a0' }, content: { type: 'pageBlock', subPage: block } },
    ],
  },
})

test('a page block opens its sub-page while the session is joined, and not while it waits to join again', async () => {
  stubFetch(200, tree)
  openWorkspace()
  await waitFor(() => expect(sockets).toHaveLength(1))
  act(() => sockets[0]!.onopen?.())
  sockets[0]!.receive(withPageBlock(subPage))
  const link = () => document.querySelector<HTMLAnchorElement>('a.page-block')!
  await waitFor(() => expect(link()).not.toBeNull())
  const opened = () => sockets.filter((socket) => socket.url.endsWith(`/pages/${subPage}/session`))

  sockets[0]!.drop()
  act(() => link().click())
  expect(opened()).toHaveLength(0)

  // The session joins again, and Editing resumes it
  await waitFor(() => expect(sockets).toHaveLength(2))
  act(() => sockets[1]!.onopen?.())
  sockets[1]!.receive({ type: 'sessionJoined', replica: 2, seq: 1 })
  // The editor draws its blocks again once it can be edited
  await waitFor(() => expect(link()).not.toBeNull())
  act(() => link().click())
  await waitFor(() => expect(opened()).toHaveLength(1))
})
