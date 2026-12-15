// @vitest-environment jsdom
import { CLOSE_CODES, encodeServerMessage, PROTOCOL_VERSION as version, type ServerMessage } from '@gotion/crdt'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createRoutesStub, Link, Outlet, useNavigate, useParams } from 'react-router'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { PageMetadata, PageTreeEntry } from '../api/types'
import type { Thread } from '../components/Comments'
import { requests, stubFetch } from '../testing'
import { Page } from './Page'
import { Workspace } from './Workspace'

// The names of the users have tests of their own: here each one is the start of their id, and none is read
vi.mock('../profiles', () => ({ useUserNames: () => (userId: string) => userId.slice(0, 8), useMe: () => undefined, showProfile: () => {}, sawMe: () => {} }))

// jsdom has no Popover API, which every browser Gotion targets has
HTMLElement.prototype.hidePopover ??= () => {}
// Nor ResizeObserver, by which the margin of the page follows the size of its threads
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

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

// The page reads its threads and the members to mention, and the sidebar the notifications: they answer with none, so each test stubs only the calls it checks
const discussed =
  (handler: (path: string, init?: RequestInit) => unknown) =>
  (path: string, init?: RequestInit) =>
    path.endsWith('/threads') ? Promise.resolve(Response.json({ threads: [] })) : path === '/v1/notifications' ? Promise.resolve(Response.json({ notifications: [] })) : path.endsWith('/members') ? Promise.resolve(Response.json({ members: [] })) : handler(path, init)

beforeEach(() => {
  sockets = []
  vi.stubGlobal('WebSocket', FakeSocket)
})
afterEach(() => {
  cleanup()
  sessionStorage.clear()
  localStorage.clear()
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
  // The measures of the page may leave too, as it closes, and the page reads its comments
  expect(requests(fetch).filter((request) => !/\/(measures|threads|members|notifications)$/.test(request))).toEqual(['GET /v1/directory'])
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
  vi.stubGlobal('fetch', vi.fn(discussed(() => new Promise<Response>((resolve) => (answer = resolve)))))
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
  vi.stubGlobal('fetch', vi.fn(discussed(() => new Promise<Response>((resolve) => (answer = resolve)))))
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

test('opening a page reads the page tree again, while the page joins its session, and once more when it joined', async () => {
  const fetch = stubFetch(200, tree)
  openWorkspace()
  await waitFor(() => expect(sockets).toHaveLength(1))
  const reads = () => requests(fetch).filter((request) => request === 'GET /v1/workspaces/w1/pages').length
  await waitFor(() => expect(reads()).toBe(1))
  await joined()
  // A change committed before the session joined reached no connection of this page
  await waitFor(() => expect(reads()).toBe(2))

  act(() => pageTree().getByRole('link', { name: 'Experiments' }).click())
  await waitFor(() => expect(sockets).toHaveLength(2))
  expect(sockets[1]!.url).toMatch(new RegExp(`pages/${subPage}/session$`))
  await waitFor(() => expect(reads()).toBe(3))

  // The page open already, opened again from the sidebar
  act(() => pageTree().getByRole('link', { name: 'Experiments' }).click())
  await waitFor(() => expect(reads()).toBe(4))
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
  expect(document.querySelector('.switcher:not([aria-busy="true"])')?.textContent).toBe('Research')
})

test('a workspace whose page tree has no root page yet asks again until it has one', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    const fetch = stubFetch(200, { pages: [] })
    openWorkspace()
    await waitFor(() => expect(requests(fetch).filter((request) => !/\/(members|notifications)$/.test(request))).toEqual(['GET /v1/workspaces/w1/pages']))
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
  await waitFor(() => expect(document.querySelector('.switcher:not([aria-busy="true"])')?.textContent).toBe('Teaching'))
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
  await waitFor(() => expect(document.querySelector('.switcher:not([aria-busy="true"])')?.textContent).toBe('Teaching'))
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(document.querySelector('.switcher:not([aria-busy="true"])')?.textContent).toBe('Teaching')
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

/** A fake Editing REST API backed by an in-memory map of pages for workspace `w1`. */
function stubEditingPages(initial: PageTreeEntry[]) {
  const pages = new Map(initial.map((entry) => [entry.pageId, { ...entry }]))
  const puts: { pageId: string; body: PageMetadata }[] = []
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/measures')) {
      return new Response(null, { status: 204 })
    }
    if (init?.method === 'PUT' && path.startsWith('/v1/pages/') && path.endsWith('/metadata')) {
      const pageId = path.slice('/v1/pages/'.length, -'/metadata'.length)
      const body = JSON.parse(String(init.body)) as PageMetadata
      puts.push({ pageId, body })
      const current = pages.get(pageId)
      if (!current) {
        return Response.json({ title: 'Not Found', status: 404 }, { status: 404, headers: { 'Content-Type': 'application/problem+json' } })
      }
      pages.set(pageId, { pageId, ...(current.parentId !== undefined && { parentId: current.parentId }), ...body })
      return new Response(null, { status: 204 })
    }
    return Response.json({ pages: [...pages.values()] })
  })
  vi.stubGlobal('fetch', fetch)
  return { fetch, pages, puts }
}

const joinWith = (index: number, message: ServerMessage) => {
  const socket = sockets[index]!
  act(() => socket.onopen?.())
  socket.receive(message)
  return socket
}

test('changing a sub-page title, icon and cover updates the page, sidebar and parent page block, also after reopening the page', async () => {
  const cover = 'https://images.test/lab.png'
  const { puts } = stubEditingPages([
    { pageId: rootPage, title: 'Research' },
    { pageId: subPage, parentId: rootPage, title: 'Experiments' },
  ])
  openWorkspace(`/workspaces/w1/pages/${subPage}`)
  await waitFor(() => expect(sockets).toHaveLength(1))
  joinWith(0, { type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })

  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => {
    expect(titleInput().value).toBe('Experiments')
    expect(titleInput().readOnly).toBe(false)
  })

  fireEvent.change(titleInput(), { target: { value: 'Lab notebook' } })
  fireEvent.click(screen.getByRole('button', { name: 'FlaskConical', hidden: true }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Link to the cover image', hidden: true }), { target: { value: cover } })
  fireEvent.click(screen.getByRole('button', { name: 'Save', hidden: true }))
  fireEvent.load(document.querySelector('form img')!)

  await waitFor(() => {
    const sidebarLink = pageTree().getByRole('link', { name: 'Lab notebook' })
    expect(sidebarLink.querySelector('svg.lucide-flask-conical')).not.toBeNull()
  })
  expect(document.querySelector('.breadcrumb')?.textContent).toContain('Lab notebook')
  expect(document.querySelector('.breadcrumb svg.lucide-flask-conical')).not.toBeNull()
  expect(document.querySelector('img.cover')?.getAttribute('src')).toBe(cover)
  expect(puts.at(-1)).toEqual({ pageId: subPage, body: { title: 'Lab notebook', icon: 'FlaskConical', cover } })

  // Navigate to the parent page and check its page block
  act(() => pageTree().getByRole('link', { name: 'Research' }).click())
  await waitFor(() => expect(sockets).toHaveLength(2))
  joinWith(1, withPageBlock(subPage))
  await waitFor(() => {
    const block = document.querySelector<HTMLAnchorElement>('a.page-block')
    expect(block?.textContent?.trim()).toBe('Lab notebook')
    expect(block?.querySelector('svg.lucide-flask-conical')).not.toBeNull()
    expect(block?.querySelector<HTMLImageElement>('img.page-block-cover')?.getAttribute('src')).toBe(cover)
  })

  // Reopen the parent page from scratch (fresh PageTree read from Editing)
  cleanup()
  sockets = []
  openWorkspace('/workspaces/w1')
  await waitFor(() => expect(sockets).toHaveLength(1))
  joinWith(0, withPageBlock(subPage))
  await waitFor(() => {
    const block = document.querySelector<HTMLAnchorElement>('a.page-block')
    expect(block?.textContent?.trim()).toBe('Lab notebook')
    expect(block?.querySelector('svg.lucide-flask-conical')).not.toBeNull()
    expect(block?.querySelector<HTMLImageElement>('img.page-block-cover')?.getAttribute('src')).toBe(cover)
    const sidebarLink = pageTree().getByRole('link', { name: 'Lab notebook' })
    expect(sidebarLink.querySelector('svg.lucide-flask-conical')).not.toBeNull()
  })
})

test('a page renamed in another window shows its new title in the page and the sidebar once Editing tells the tree changed, without a reload', async () => {
  const { pages } = stubEditingPages([
    { pageId: rootPage, title: 'Research' },
    { pageId: subPage, parentId: rootPage, title: 'Experiments' },
  ])
  openWorkspace(`/workspaces/w1/pages/${subPage}`)
  await waitFor(() => expect(sockets).toHaveLength(1))
  const socket = joinWith(0, { type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => expect(titleInput().value).toBe('Experiments'))

  // Saved by the other window, which this one learns only from Editing
  pages.set(subPage, { pageId: subPage, parentId: rootPage, title: 'Lab notebook', icon: 'FlaskConical' })
  socket.receive({ type: 'pageTreeChanged' })

  await waitFor(() => expect(titleInput().value).toBe('Lab notebook'))
  expect(pageTree().getByRole('link', { name: 'Lab notebook' }).querySelector('svg.lucide-flask-conical')).not.toBeNull()
})

test('the read when the page joined, answering before the read of the opening, leaves the header editable', async () => {
  const opening = Promise.withResolvers<Response>()
  let reads = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string) => {
      if (path === '/v1/workspaces/w1/pages' && ++reads === 1) return opening.promise
      return Response.json(tree)
    }),
  )
  openWorkspace(`/workspaces/w1/pages/${subPage}`)
  await waitFor(() => expect(sockets).toHaveLength(1))
  await waitFor(() => expect(reads).toBe(1))
  joinWith(0, { type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => expect(titleInput().value).toBe('Experiments'))

  await act(async () => opening.resolve(Response.json(tree)))
  await waitFor(() => expect(titleInput().readOnly).toBe(false))
})

test('a change of the tree whose read a save of this window overtook is read again, so it still shows', async () => {
  const pages = new Map<string, PageTreeEntry>([
    [rootPage, { pageId: rootPage, title: 'Research' }],
    [subPage, { pageId: subPage, parentId: rootPage, title: 'Experiments' }],
  ])
  const held = Promise.withResolvers<void>()
  let hold = false
  vi.stubGlobal(
    'fetch',
    vi.fn(discussed(async (path: string, init?: RequestInit) => {
      if (init?.method === 'PUT' && path.endsWith('/metadata')) {
        const pageId = path.slice('/v1/pages/'.length, -'/metadata'.length)
        pages.set(pageId, { ...pages.get(pageId)!, ...(JSON.parse(String(init.body)) as PageMetadata) })
        return new Response(null, { status: 204 })
      }
      if (path !== '/v1/workspaces/w1/pages') return new Response(null, { status: 204 })
      const answer = Response.json({ pages: [...pages.values()] })
      if (hold) {
        hold = false
        await held.promise
      }
      return answer
    })),
  )
  openWorkspace(`/workspaces/w1/pages/${subPage}`)
  await waitFor(() => expect(sockets).toHaveLength(1))
  const socket = joinWith(0, { type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })
  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => expect(titleInput().readOnly).toBe(false))

  // Renamed by another window, while this one renames its own page before the read of the change answers
  pages.set(rootPage, { pageId: rootPage, title: 'Lab' })
  hold = true
  socket.receive({ type: 'pageTreeChanged' })
  await waitFor(() => expect(hold).toBe(false))
  fireEvent.change(titleInput(), { target: { value: 'Trial' } })
  await waitFor(() => expect(pages.get(subPage)!.title).toBe('Trial'))
  await act(() => new Promise((resolve) => setTimeout(resolve)))
  await act(async () => held.resolve())

  await waitFor(() => expect(pageTree().getByRole('link', { name: 'Lab' })).toBeTruthy())
  expect(titleInput().value).toBe('Trial')
})

test('removing the icon and cover of a sub-page clears them from the page, sidebar and parent page block', async () => {
  const cover = 'https://images.test/lab.png'
  const { puts } = stubEditingPages([
    { pageId: rootPage, title: 'Research' },
    { pageId: subPage, parentId: rootPage, title: 'Experiments', icon: 'FlaskConical', cover },
  ])
  openWorkspace(`/workspaces/w1/pages/${subPage}`)
  await waitFor(() => expect(sockets).toHaveLength(1))
  joinWith(0, { type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } })

  await waitFor(() => expect(document.querySelector('img.cover')?.getAttribute('src')).toBe(cover))
  for (const button of screen.getAllByRole('button', { name: 'Remove', hidden: true })) {
    fireEvent.click(button)
  }

  await waitFor(() => {
    expect(document.querySelector('img.cover')).toBeNull()
    expect(pageTree().getByRole('link', { name: 'Experiments' }).querySelector('svg.lucide-file-text')).not.toBeNull()
  })
  expect(puts.at(-1)).toEqual({ pageId: subPage, body: { title: 'Experiments' } })

  act(() => pageTree().getByRole('link', { name: 'Research' }).click())
  await waitFor(() => expect(sockets).toHaveLength(2))
  joinWith(1, withPageBlock(subPage))
  await waitFor(() => {
    const block = document.querySelector<HTMLAnchorElement>('a.page-block')
    expect(block?.textContent?.trim()).toBe('Experiments')
    expect(block?.querySelector('svg.lucide-file-text')).not.toBeNull()
    expect(block?.querySelector('img.page-block-cover')).toBeNull()
  })
})

test('a page block whose sub-page is not in the page tree shows as Untitled until a later read brings it', async () => {
  const cover = 'https://images.test/new.png'
  const missingSub = 'dead0000-0000-4000-8000-000000000002'
  let pages: PageTreeEntry[] = [{ pageId: rootPage, title: 'Research' }]
  vi.stubGlobal(
    'fetch',
    vi.fn(discussed(async (path: string) => (path.endsWith('/measures') ? new Response(null, { status: 204 }) : Response.json({ pages })))),
  )

  openWorkspace('/workspaces/w1')
  await waitFor(() => expect(sockets).toHaveLength(1))
  joinWith(0, withPageBlock(missingSub))
  await waitFor(() => {
    const block = document.querySelector<HTMLAnchorElement>('a.page-block')
    expect(block?.textContent?.trim()).toBe('Untitled')
    expect(block?.querySelector('svg.lucide-file-text')).not.toBeNull()
    expect(block?.querySelector('img.page-block-cover')).toBeNull()
  })

  // Next read of the page tree brings the sub-page (reopening the current page from the sidebar)
  pages = [
    { pageId: rootPage, title: 'Research' },
    { pageId: missingSub, parentId: rootPage, title: 'Fresh sub-page', icon: 'Rocket', cover },
  ]
  act(() => pageTree().getByRole('link', { name: 'Research' }).click())
  await waitFor(() => {
    const block = document.querySelector<HTMLAnchorElement>('a.page-block')
    expect(block?.textContent?.trim()).toBe('Fresh sub-page')
    expect(block?.querySelector('svg.lucide-rocket')).not.toBeNull()
    expect(block?.querySelector<HTMLImageElement>('img.page-block-cover')?.getAttribute('src')).toBe(cover)
  })
})

test('a read of the page tree started before a metadata change answered does not overwrite the new metadata', async () => {
  const put = Promise.withResolvers<Response>()
  const staleRead = Promise.withResolvers<Response>()
  const retryRead = Promise.withResolvers<Response>()
  let reads = 0
  const initial: PageTreeEntry[] = [
    { pageId: rootPage, title: 'Research' },
    { pageId: subPage, parentId: rootPage, title: 'Old title' },
  ]
  const updated: PageTreeEntry[] = [
    { pageId: rootPage, title: 'Research' },
    { pageId: subPage, parentId: rootPage, title: 'New title' },
  ]
  vi.stubGlobal(
    'fetch',
    vi.fn(discussed((path: string, init?: RequestInit) => {
      if (path.endsWith('/measures')) return Promise.resolve(new Response(null, { status: 204 }))
      if (init?.method === 'PUT') return put.promise
      reads++
      if (reads === 1) return Promise.resolve(Response.json({ pages: initial }))
      if (reads === 2) return staleRead.promise
      return retryRead.promise
    })),
  )

  openWorkspace(`/workspaces/w1/pages/${subPage}`)
  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => {
    expect(titleInput().value).toBe('Old title')
    expect(titleInput().readOnly).toBe(false)
  })

  // Start the save, then trigger a read (reopening the same page) before Editing answers the PUT
  fireEvent.change(titleInput(), { target: { value: 'New title' } })
  act(() => pageTree().getByRole('link', { name: 'Old title' }).click())
  await waitFor(() => expect(reads).toBe(2))

  await act(async () => put.resolve(new Response(null, { status: 204 })))
  await waitFor(() => expect(pageTree().getByRole('link', { name: 'New title' })).toBeTruthy())

  // The earlier read now arrives with Old title, is dropped, and triggers a fresh retry read
  await act(async () => staleRead.resolve(Response.json({ pages: initial })))
  expect(titleInput().value).toBe('New title')
  expect(pageTree().getByRole('link', { name: 'New title' })).toBeTruthy()
  await waitFor(() => expect(reads).toBe(3))

  await act(async () => retryRead.resolve(Response.json({ pages: updated })))
  await waitFor(() => expect(titleInput().readOnly).toBe(false))
})

test('a Viewer reads the metadata from the page tree in the page, sidebar and page block without editing it', async () => {
  const cover = 'https://images.test/teaching.png'
  stubFetch(200, {
    pages: [
      { pageId: rootPage, title: 'Syllabus', icon: 'BookOpen', cover },
      { pageId: subPage, parentId: rootPage, title: 'Week 1', icon: 'Calendar', cover },
    ],
  })
  openWorkspace('/workspaces/w2')
  await waitFor(() => expect(sockets).toHaveLength(1))
  joinWith(0, withPageBlock(subPage))

  await waitFor(() => {
    expect((screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement).value).toBe('Syllabus')
    expect((screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement).readOnly).toBe(true)
    expect(screen.queryByRole('button', { name: 'Change icon' })).toBeNull()
    expect(document.querySelector('img.cover')?.getAttribute('src')).toBe(cover)
    const block = document.querySelector<HTMLAnchorElement>('a.page-block')
    expect(block?.textContent?.trim()).toBe('Week 1')
    expect(block?.querySelector('svg.lucide-calendar')).not.toBeNull()
    expect(block?.querySelector<HTMLImageElement>('img.page-block-cover')?.getAttribute('src')).toBe(cover)
  })
})

test('when Editing refuses a metadata save, the page reverts to the page tree and shows an alert', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(discussed(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/measures')) return new Response(null, { status: 204 })
      if (init?.method === 'PUT') {
        return Response.json(
          { title: 'Forbidden', status: 403, detail: 'your role may only read the content of this workspace' },
          { status: 403, headers: { 'Content-Type': 'application/problem+json' } },
        )
      }
      return Response.json(tree)
    })),
  )

  openWorkspace(`/workspaces/w1/pages/${subPage}`)
  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => {
    expect(titleInput().value).toBe('Experiments')
    expect(titleInput().readOnly).toBe(false)
  })

  fireEvent.change(titleInput(), { target: { value: 'Should revert' } })
  await waitFor(() => {
    expect(screen.getByRole('alert').textContent).toBe('your role may only read the content of this workspace')
    expect(titleInput().value).toBe('Experiments')
  })
  expect(pageTree().getByRole('link', { name: 'Experiments' })).toBeTruthy()
})

test('a page header stays read-only until the page tree loads its metadata', async () => {
  const firstRead = Promise.withResolvers<Response>()
  vi.stubGlobal(
    'fetch',
    vi.fn(discussed((path: string) => (path.endsWith('/measures') ? Promise.resolve(new Response(null, { status: 204 })) : firstRead.promise))),
  )

  openWorkspace(`/workspaces/w1/pages/${subPage}`)
  const titleInput = (await screen.findByRole('textbox', { name: 'Title' })) as HTMLInputElement
  expect(titleInput.readOnly).toBe(true)
  expect(screen.queryByRole('button', { name: 'Add icon' })).toBeNull()

  await act(async () => firstRead.resolve(Response.json(tree)))
  await waitFor(() => {
    expect(titleInput.value).toBe('Experiments')
    expect(titleInput.readOnly).toBe(false)
    expect(screen.getByRole('button', { name: 'Add icon' })).toBeTruthy()
  })
})

test('leaving and reopening a page while a rename is still in flight keeps the pending title when an icon is chosen', async () => {
  const puts = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
  const saved: PageMetadata[] = []
  const initial: PageTreeEntry[] = [
    { pageId: rootPage, title: 'Research' },
    { pageId: subPage, parentId: rootPage, title: 'Experiments' },
  ]
  let current = initial
  vi.stubGlobal(
    'fetch',
    vi.fn(discussed((path: string, init?: RequestInit) => {
      if (path.endsWith('/measures')) return Promise.resolve(new Response(null, { status: 204 }))
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as PageMetadata
        saved.push(body)
        const pending = puts[saved.length - 1]!.promise
        return pending.then((response) => {
          current = [initial[0]!, { pageId: subPage, parentId: rootPage, ...body }]
          return response
        })
      }
      return Promise.resolve(Response.json({ pages: current }))
    })),
  )

  openWorkspace(`/workspaces/w1/pages/${subPage}`)
  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => {
    expect(titleInput().value).toBe('Experiments')
    expect(titleInput().readOnly).toBe(false)
  })

  fireEvent.change(titleInput(), { target: { value: 'Lab notebook' } })
  expect(saved).toEqual([{ title: 'Lab notebook' }])

  // Leave for root and immediately come back before the first PUT answers
  act(() => pageTree().getByRole('link', { name: 'Research' }).click())
  await waitFor(() => expect(titleInput().value).toBe('Research'))
  act(() => pageTree().getByRole('link', { name: 'Experiments' }).click())
  await waitFor(() => expect(titleInput().value).toBe('Lab notebook'))

  // Pick an icon while the rename PUT is still in flight
  fireEvent.click(screen.getByRole('button', { name: 'FlaskConical', hidden: true }))
  expect(saved).toEqual([{ title: 'Lab notebook' }])

  await act(async () => puts[0]!.resolve(new Response(null, { status: 204 })))
  await waitFor(() => expect(saved).toEqual([{ title: 'Lab notebook' }, { title: 'Lab notebook', icon: 'FlaskConical' }]))
  await act(async () => puts[1]!.resolve(new Response(null, { status: 204 })))

  await waitFor(() => {
    const sidebarLink = pageTree().getByRole('link', { name: 'Lab notebook' })
    expect(sidebarLink.querySelector('svg.lucide-flask-conical')).not.toBeNull()
  })
  expect(titleInput().value).toBe('Lab notebook')
})

test('a delayed 204 from a metadata save does not cancel leaving a workspace after a 404 tree read', async () => {
  const put = Promise.withResolvers<Response>()
  const directory = Promise.withResolvers<Response>()
  let treeReads = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(discussed((path: string, init?: RequestInit) => {
      if (path.endsWith('/measures')) return Promise.resolve(new Response(null, { status: 204 }))
      if (path === '/v1/directory') return directory.promise
      if (init?.method === 'PUT') return put.promise
      treeReads++
      if (path === '/v1/workspaces/w1/pages' && treeReads === 1) return Promise.resolve(Response.json(tree))
      if (path === '/v1/workspaces/w1/pages') {
        return Promise.resolve(Response.json({ title: 'Not Found', status: 404 }, { status: 404, headers: { 'Content-Type': 'application/problem+json' } }))
      }
      return Promise.resolve(Response.json({ pages: [{ pageId: rootPage, title: 'Teaching' }] }))
    })),
  )

  openWorkspace(`/workspaces/w1/pages/${subPage}`)
  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => {
    expect(titleInput().value).toBe('Experiments')
    expect(titleInput().readOnly).toBe(false)
  })

  fireEvent.change(titleInput(), { target: { value: 'Before removal' } })
  // Reopen the page to trigger a tree read that returns 404 (membership revoked)
  act(() => pageTree().getByRole('link', { name: 'Experiments' }).click())
  await waitFor(() => expect(treeReads).toBe(2))

  // Delayed 204 arrives before the directory check finishes
  await act(async () => put.resolve(new Response(null, { status: 204 })))
  await act(async () => directory.resolve(Response.json({ workspaces: [teaching] })))
  await waitFor(() => expect(document.querySelector('.switcher:not([aria-busy="true"])')?.textContent).toBe('Teaching'))
})

test('switching workspaces and returning while a metadata save is in flight keeps writes ordered on Editing', async () => {
  const puts = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
  const sent: PageMetadata[] = []
  let w1Title = 'Experiments'
  vi.stubGlobal(
    'fetch',
    vi.fn(discussed((path: string, init?: RequestInit) => {
      if (path.endsWith('/measures')) return Promise.resolve(new Response(null, { status: 204 }))
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as PageMetadata
        sent.push(body)
        return puts[sent.length - 1]!.promise.then((response) => {
          w1Title = body.title
          return response
        })
      }
      if (path === '/v1/workspaces/w2/pages') return Promise.resolve(Response.json({ pages: [{ pageId: rootPage, title: 'Teaching' }] }))
      return Promise.resolve(Response.json({ pages: [{ pageId: rootPage, title: 'Research' }, { pageId: subPage, parentId: rootPage, title: w1Title }] }))
    })),
  )

  openWorkspace(`/workspaces/w1/pages/${subPage}`)
  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => {
    expect(titleInput().value).toBe('Experiments')
    expect(titleInput().readOnly).toBe(false)
  })

  fireEvent.change(titleInput(), { target: { value: 'Older edit' } })
  expect(sent).toEqual([{ title: 'Older edit' }])

  // Switch to Teaching and back to Research while the first PUT is still in flight
  act(() => screen.getByRole('link', { name: 'Teaching Viewer', hidden: true }).click())
  await waitFor(() => expect(document.querySelector('.switcher:not([aria-busy="true"])')?.textContent).toBe('Teaching'))
  act(() => screen.getByRole('link', { name: 'Research Editor', hidden: true }).click())
  await waitFor(() => expect(pageTree().getByRole('link', { name: 'Experiments' })).toBeTruthy())

  act(() => pageTree().getByRole('link', { name: 'Experiments' }).click())
  await waitFor(() => {
    expect(titleInput().value).toBe('Older edit')
    expect(titleInput().readOnly).toBe(false)
  })

  fireEvent.change(titleInput(), { target: { value: 'Newer edit' } })
  expect(sent).toEqual([{ title: 'Older edit' }])

  await act(async () => puts[0]!.resolve(new Response(null, { status: 204 })))
  await waitFor(() => expect(sent).toEqual([{ title: 'Older edit' }, { title: 'Newer edit' }]))
  await act(async () => puts[1]!.resolve(new Response(null, { status: 204 })))

  await waitFor(() => expect(pageTree().getByRole('link', { name: 'Newer edit' })).toBeTruthy())
  expect(w1Title).toBe('Newer edit')
})

test('reopening a page keeps metadata controls read-only until the fresh read answers so another member icon change is not overwritten', async () => {
  const reopenRead = Promise.withResolvers<Response>()
  const puts: PageMetadata[] = []
  let reads = 0
  const initial: PageTreeEntry[] = [
    { pageId: rootPage, title: 'Research' },
    { pageId: subPage, parentId: rootPage, title: 'Experiments', icon: 'Star' },
  ]
  const updatedByBob: PageTreeEntry[] = [
    { pageId: rootPage, title: 'Research' },
    { pageId: subPage, parentId: rootPage, title: 'Experiments', icon: 'Rocket' },
  ]
  vi.stubGlobal(
    'fetch',
    vi.fn(discussed((path: string, init?: RequestInit) => {
      if (path.endsWith('/measures')) return Promise.resolve(new Response(null, { status: 204 }))
      if (init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)) as PageMetadata)
        return Promise.resolve(new Response(null, { status: 204 }))
      }
      reads++
      if (reads === 1) return Promise.resolve(Response.json({ pages: initial }))
      return reopenRead.promise
    })),
  )

  openWorkspace('/workspaces/w1')
  await waitFor(() => expect(pageTree().getByRole('link', { name: 'Experiments' })).toBeTruthy())

  // Navigate to subPage while its fresh read is pending
  act(() => pageTree().getByRole('link', { name: 'Experiments' }).click())
  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => expect(reads).toBe(2))
  expect(titleInput().readOnly).toBe(true)
  expect(screen.queryByRole('button', { name: 'Change icon' })).toBeNull()

  // Fresh read answers with Bob's Rocket icon
  await act(async () => reopenRead.resolve(Response.json({ pages: updatedByBob })))
  await waitFor(() => {
    expect(titleInput().readOnly).toBe(false)
    expect(document.querySelector('.page-title > svg.lucide-rocket')).not.toBeNull()
  })

  fireEvent.change(titleInput(), { target: { value: 'Lab notebook' } })
  await waitFor(() => expect(puts).toEqual([{ title: 'Lab notebook', icon: 'Rocket' }]))
})

test('a reopened page shows the alert when a pending rename started before leaving is refused by Editing', async () => {
  const put = Promise.withResolvers<Response>()
  vi.stubGlobal(
    'fetch',
    vi.fn(discussed((path: string, init?: RequestInit) => {
      if (path.endsWith('/measures')) return Promise.resolve(new Response(null, { status: 204 }))
      if (init?.method === 'PUT') return put.promise
      return Promise.resolve(Response.json(tree))
    })),
  )

  openWorkspace(`/workspaces/w1/pages/${subPage}`)
  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => {
    expect(titleInput().value).toBe('Experiments')
    expect(titleInput().readOnly).toBe(false)
  })

  fireEvent.change(titleInput(), { target: { value: 'Refused rename' } })
  act(() => pageTree().getByRole('link', { name: 'Untitled' }).click())
  await waitFor(() => expect(titleInput().value).toBe(''))
  act(() => pageTree().getByRole('link', { name: 'Experiments' }).click())
  await waitFor(() => expect(titleInput().value).toBe('Refused rename'))

  await act(async () =>
    put.resolve(
      Response.json(
        { title: 'Forbidden', status: 403, detail: 'your role may only read the content of this workspace' },
        { status: 403, headers: { 'Content-Type': 'application/problem+json' } },
      ),
    ),
  )
  await waitFor(() => {
    expect(titleInput().value).toBe('Experiments')
    expect(screen.getByRole('alert').textContent).toBe('your role may only read the content of this workspace')
  })
})

test('a save on another page completing during a navigation read retries the read before enabling edits on the opened page', async () => {
  const putA = Promise.withResolvers<Response>()
  const discardedRead = Promise.withResolvers<Response>()
  const freshRead = Promise.withResolvers<Response>()
  const pageB = 'beef0000-0000-4000-8000-000000000002'
  let reads = 0
  const puts: { path: string; body: PageMetadata }[] = []
  const initial: PageTreeEntry[] = [
    { pageId: rootPage, title: 'Research' },
    { pageId: subPage, parentId: rootPage, title: 'Page A' },
    { pageId: pageB, parentId: rootPage, title: 'Page B', icon: 'Star' },
  ]
  const freshPages: PageTreeEntry[] = [
    { pageId: rootPage, title: 'Research' },
    { pageId: subPage, parentId: rootPage, title: 'Page A renamed' },
    { pageId: pageB, parentId: rootPage, title: 'Page B', icon: 'Rocket' },
  ]
  vi.stubGlobal(
    'fetch',
    vi.fn(discussed((path: string, init?: RequestInit) => {
      if (path.endsWith('/measures')) return Promise.resolve(new Response(null, { status: 204 }))
      if (init?.method === 'PUT') {
        puts.push({ path, body: JSON.parse(String(init.body)) as PageMetadata })
        return puts.length === 1 ? putA.promise : Promise.resolve(new Response(null, { status: 204 }))
      }
      reads++
      if (reads === 1) return Promise.resolve(Response.json({ pages: initial }))
      if (reads === 2) return discardedRead.promise
      return freshRead.promise
    })),
  )

  openWorkspace(`/workspaces/w1/pages/${subPage}`)
  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => {
    expect(titleInput().value).toBe('Page A')
    expect(titleInput().readOnly).toBe(false)
  })

  // Start renaming Page A, then navigate to Page B while Page A's PUT is in flight
  fireEvent.change(titleInput(), { target: { value: 'Page A renamed' } })
  act(() => pageTree().getByRole('link', { name: 'Page B' }).click())
  await waitFor(() => expect(reads).toBe(2))
  expect(titleInput().readOnly).toBe(true)

  // Page A's PUT completes before Page B's GET answers, so Page B's first GET is stale and must retry
  await act(async () => putA.resolve(new Response(null, { status: 204 })))
  await act(async () => discardedRead.resolve(Response.json({ pages: initial })))
  await waitFor(() => expect(reads).toBe(3))
  expect(titleInput().readOnly).toBe(true)

  // Retry GET supplies Page B's updated Rocket icon from another member and enables editing
  await act(async () => freshRead.resolve(Response.json({ pages: freshPages })))
  await waitFor(() => {
    expect(titleInput().readOnly).toBe(false)
    expect(document.querySelector('.page-title > svg.lucide-rocket')).not.toBeNull()
  })

  fireEvent.change(titleInput(), { target: { value: 'Page B renamed' } })
  await waitFor(() => expect(puts.at(-1)).toEqual({ path: `/v1/pages/${pageB}/metadata`, body: { title: 'Page B renamed', icon: 'Rocket' } }))
})

test('returning via Back to a reused history key after a failed read keeps metadata controls read-only until the new read applies', async () => {
  const backRead = Promise.withResolvers<Response>()
  let reads = 0
  const initial: PageTreeEntry[] = [
    { pageId: rootPage, title: 'Research', icon: 'Star' },
    { pageId: subPage, parentId: rootPage, title: 'Experiments' },
  ]
  const updated: PageTreeEntry[] = [
    { pageId: rootPage, title: 'Research', icon: 'Rocket' },
    { pageId: subPage, parentId: rootPage, title: 'Experiments' },
  ]
  vi.stubGlobal(
    'fetch',
    vi.fn(discussed((path: string) => {
      if (path.endsWith('/measures')) return Promise.resolve(new Response(null, { status: 204 }))
      reads++
      if (reads === 1) return Promise.resolve(Response.json({ pages: initial }))
      if (reads === 2) return Promise.resolve(Response.json({ title: 'Service Unavailable', status: 503 }, { status: 503, headers: { 'Content-Type': 'application/problem+json' } }))
      return backRead.promise
    })),
  )

  function WorkspaceWithBack() {
    const navigate = useNavigate()
    return (
      <>
        <button type="button" onClick={() => navigate(-1)}>
          Back
        </button>
        <Workspace />
      </>
    )
  }

  const Stub = createRoutesStub([
    {
      id: 'workspace',
      path: '/workspaces/:workspaceId',
      loader: async () => ({ workspaces: [research], current: research }),
      Component: WorkspaceWithBack,
      children: [
        { index: true, Component: Page },
        { path: 'pages/:pageId', Component: Page },
      ],
    },
  ])
  render(<Stub initialEntries={['/workspaces/w1']} />)

  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => {
    expect(titleInput().value).toBe('Research')
    expect(titleInput().readOnly).toBe(false)
  })

  // Navigate to subPage whose read fails with 503
  act(() => pageTree().getByRole('link', { name: 'Experiments' }).click())
  await waitFor(() => expect(reads).toBe(2))
  expect(titleInput().readOnly).toBe(true)

  // Press Back, reusing root's previous history key
  act(() => screen.getByRole('button', { name: 'Back' }).click())
  await waitFor(() => expect(reads).toBe(3))
  expect(titleInput().readOnly).toBe(true)

  await act(async () => backRead.resolve(Response.json({ pages: updated })))
  await waitFor(() => {
    expect(titleInput().readOnly).toBe(false)
    expect(document.querySelector('.page-title > svg.lucide-rocket')).not.toBeNull()
  })
})

test('an uppercase page UUID in the route matches the page tree and saves metadata', async () => {
  const { puts } = stubEditingPages([
    { pageId: rootPage, title: 'Research' },
    { pageId: subPage, parentId: rootPage, title: 'Experiments', icon: 'Star' },
  ])
  openWorkspace(`/workspaces/w1/pages/${subPage.toUpperCase()}`)
  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => {
    expect(titleInput().value).toBe('Experiments')
    expect(titleInput().readOnly).toBe(false)
  })
  fireEvent.change(titleInput(), { target: { value: 'Lab notebook' } })
  await waitFor(() => expect(puts).toEqual([{ pageId: subPage, body: { title: 'Lab notebook', icon: 'Star' } }]))
})

test('a save that fails after leaving a page keeps its alert until the user reopens the page and leaves it again', async () => {
  const put = Promise.withResolvers<Response>()
  vi.stubGlobal(
    'fetch',
    vi.fn(discussed((path: string, init?: RequestInit) => {
      if (path.endsWith('/measures')) return Promise.resolve(new Response(null, { status: 204 }))
      if (init?.method === 'PUT') return put.promise
      return Promise.resolve(Response.json(tree))
    })),
  )

  openWorkspace(`/workspaces/w1/pages/${subPage}`)
  const titleInput = () => screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement
  await waitFor(() => {
    expect(titleInput().value).toBe('Experiments')
    expect(titleInput().readOnly).toBe(false)
  })

  fireEvent.change(titleInput(), { target: { value: 'Refused after leaving' } })
  act(() => pageTree().getByRole('link', { name: 'Untitled' }).click())
  await waitFor(() => expect(titleInput().value).toBe(''))

  // Save fails while the user is on the root page
  await act(async () =>
    put.resolve(
      Response.json(
        { title: 'Forbidden', status: 403, detail: 'your role may only read the content of this workspace' },
        { status: 403, headers: { 'Content-Type': 'application/problem+json' } },
      ),
    ),
  )

  // Reopen subPage: the alert is still shown across the reopening GET
  act(() => pageTree().getByRole('link', { name: 'Experiments' }).click())
  await waitFor(() => {
    expect(titleInput().value).toBe('Experiments')
    expect(screen.getByRole('alert').textContent).toBe('your role may only read the content of this workspace')
  })

  // Leave subPage after seeing the alert and return: the alert is now cleared
  act(() => pageTree().getByRole('link', { name: 'Untitled' }).click())
  await waitFor(() => expect(titleInput().value).toBe(''))
  act(() => pageTree().getByRole('link', { name: 'Experiments' }).click())
  await waitFor(() => expect(titleInput().value).toBe('Experiments'))
  expect(screen.queryByRole('alert')).toBeNull()
})

test('page comments go above the title and block threads at the right of their block, and a failed draft stays (US-09)', async () => {
  const comment = { commentId: 'c1', authorId: alice, text: 'Check this', mentions: [] }
  let threads: Thread[] = [{ threadId: 't1', pageId: 'p1', blockId: { replica: 1, counter: 1 }, resolved: false, comments: [comment] }]
  let refuse = true
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body))
    if (path.endsWith('/members')) return Response.json({ members: [{ userId: alice }] })
    if (path === '/v1/pages/p1/threads' && init?.method === 'POST') {
      if (refuse) {
        refuse = false
        return Response.json({ title: 'Try again', status: 503 }, { status: 503 })
      }
      const thread = { threadId: 't2', pageId: 'p1', resolved: false, comments: [{ ...comment, commentId: 'c2', text: body.text }] }
      threads = [...threads, thread]
      return Response.json(thread, { status: 201 })
    }
    if (path === '/v1/pages/p1/threads') return Response.json({ threads })
    if (path === '/v1/threads/t1/comments') {
      threads = threads.map((t) => (t.threadId === 't1' ? { ...t, comments: [...t.comments, { ...comment, commentId: 'c3', text: body.text }] } : t))
      return Response.json(comment, { status: 201 })
    }
    if (path === '/v1/threads/t1/resolve') {
      threads = threads.map((t) => (t.threadId === 't1' ? { ...t, resolved: true } : t))
    }
    return new Response(null, { status: 204 })
  })
  vi.stubGlobal('fetch', fetch)
  open()
  await joined()
  const block = await screen.findByRole('region', { name: 'Comments on the block' })
  expect(within(block).getByText('Check this')).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: 'Add comment' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Comment' }), { target: { value: 'About the page' } })
  fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
  await screen.findByText('Try again')
  expect(screen.getByDisplayValue('About the page')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
  await screen.findByText('About the page')
  const onPage = screen.getByRole('region', { name: 'Comments on the page' })
  expect(within(onPage).getByText('About the page')).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: 'Comment' })).toBeNull()
  // Above the title
  expect(onPage.compareDocumentPosition(screen.getByRole('textbox', { name: 'Title' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

  fireEvent.change(within(block).getByRole('textbox', { name: 'Reply' }), { target: { value: 'OK' } })
  fireEvent.click(within(block).getByRole('button', { name: 'Reply' }))
  await within(block).findByText('OK')
  fireEvent.click(within(block).getByRole('button', { name: 'Resolve' }))
  // Once the thread has closed
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Comments on the block' })).toBeNull(), { timeout: 3000 })
  expect(requests(fetch).filter((r) => r.startsWith('POST'))).toEqual([
    'POST /v1/pages/p1/threads', 'POST /v1/pages/p1/threads', 'POST /v1/threads/t1/comments', 'POST /v1/threads/t1/resolve',
  ])
  const opened = fetch.mock.calls.filter(([path, init]) => path === '/v1/pages/p1/threads' && init?.method === 'POST')
  expect(JSON.parse(String(opened[1]![1]?.body))).toEqual({ text: 'About the page', mentions: [] })
})

test('the path links every ancestor', async () => {
  stubEditingPages([
    { pageId: rootPage, title: 'Start' },
    { pageId: 'middle', parentId: rootPage, title: 'Notes' },
    { pageId: subPage, parentId: 'middle', title: 'Trial' },
  ])
  openWorkspace('/workspaces/w1/pages/' + subPage)
  const socket = await joined()
  const path = within(screen.getByRole('navigation', { name: 'Page path' }))
  expect(path.getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
    ['Research', '/workspaces/w1'], ['Start', '/workspaces/w1'], ['Notes', '/workspaces/w1/pages/middle'],
  ])
  expect(path.getByText('Trial').getAttribute('aria-current')).toBe('page')
  socket.receive({ type: 'presence', collaborators: [bob, alice] })
  expect(collaborators()).toEqual(['Bb0b00000', 'Aa11ce000'])
})
