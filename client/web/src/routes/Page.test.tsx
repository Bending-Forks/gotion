// @vitest-environment jsdom
import { CLOSE_CODES, encodeServerMessage, PROTOCOL_VERSION as version, type ServerMessage } from '@gotion/crdt'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { createRoutesStub, Outlet, useParams } from 'react-router'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { requests, stubFetch } from '../testing'
import { Page } from './Page'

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
afterEach(cleanup)

const research = { workspaceId: 'w1', name: 'Research', role: 'Editor' as const, main: true }
const teaching = { workspaceId: 'w2', name: 'Teaching', role: 'Viewer' as const, main: false }
const alice = 'a11ce000-0000-4000-8000-000000000001'
const bob = 'b0b00000-0000-4000-8000-000000000002'

function open() {
  const Root = () => <p>Root page of {useParams().workspaceId}</p>
  const Stub = createRoutesStub([
    {
      id: 'workspace',
      path: '/workspaces/:workspaceId',
      loader: () => ({ workspaces: [research, teaching], current: research }),
      Component: Outlet,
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
  expect(requests(fetch)).toEqual(['GET /v1/directory'])
})

test('a page the user may no longer read leaves for the root page of its workspace when the user is still in it', async () => {
  stubFetch(200, { workspaces: [research, teaching] })
  open()
  const socket = await joined()
  socket.drop(CLOSE_CODES.forbidden)
  await screen.findByText('Root page of w1')
})
