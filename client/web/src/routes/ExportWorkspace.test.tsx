// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createRoutesStub } from 'react-router'
import { afterEach, expect, test } from 'vitest'
import { requests, stubFetch } from '../testing'
import { Settings } from './Settings'

afterEach(cleanup)

async function openSettings(role: string) {
  const current = { workspaceId: 'w1', name: 'Research', role, main: true }
  const Stub = createRoutesStub([
    {
      id: 'workspace',
      path: '/workspaces/:workspaceId',
      loader: () => ({ current, workspaces: [current] }),
      HydrateFallback: () => null,
      children: [{ path: 'settings', Component: Settings, loader: () => ({ members: [], invitations: [] }) }],
    },
    { path: '/sign-in', Component: () => <h1>Sign in</h1> },
  ])
  render(<Stub initialEntries={['/workspaces/w1/settings']} />)
  await screen.findByRole('heading', { name: 'Settings' })
  return screen.queryByRole('button', { name: /Download Markdown/ })
}

test.each(['Editor', 'Viewer'])('a %s has no workspace download', async (role) => {
  expect(await openSettings(role)).toBeNull()
})

test('an Admin sees a refusal in Settings and can retry without opening the workspace again', async () => {
  const fetch = stubFetch(403, { title: 'Forbidden', status: 403, detail: 'Only an Admin can export this workspace.' })
  const button = await openSettings('Admin')
  fireEvent.click(button!)
  expect((await screen.findByRole('alert')).textContent).toBe('Only an Admin can export this workspace.')
  expect(button!.hasAttribute('disabled')).toBe(false)
  expect(requests(fetch)).toEqual(['GET /v1/workspaces/w1/export'])
})

test('an interrupted ZIP reports a download failure', async () => {
  const stream = new ReadableStream({ start(controller) { controller.error(new TypeError('terminated')) } })
  stubFetch(200).mockResolvedValueOnce(new Response(stream, { headers: { 'Content-Type': 'application/zip' } }))
  fireEvent.click((await openSettings('Admin'))!)
  expect((await screen.findByRole('alert')).textContent).toMatch(/could not download/i)
})

test('a download after the session expired goes to sign-in', async () => {
  stubFetch(401)
  fireEvent.click((await openSettings('Admin'))!)
  expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy()
})

test('leaving Settings cancels the download while it is still reading the archive', async () => {
  const fetch = stubFetch(200).mockResolvedValueOnce(new Response(new ReadableStream(), { headers: { 'Content-Type': 'application/zip' } }))
  const button = await openSettings('Admin')
  fireEvent.click(button!)
  expect(button!.hasAttribute('disabled')).toBe(true)
  cleanup()
  expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true)
})
