// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { signUp } from '../routes/SignUp'
import { signIn } from '../routes/SignIn'
import { profileAction } from '../routes/Profile'
import { form, requests, stubFetch } from '../testing'
import { forgetProfiles, sawMe, showProfile, useMe } from '../profiles'
import { User } from './User'

afterEach(() => {
  cleanup()
  forgetProfiles()
})

const alice = 'a11ce000-0000-4000-8000-000000000001'
const bob = 'b0b00000-0000-4000-8000-000000000002'
const carol = 'ca401000-0000-4000-8000-000000000003'

test('the users shown together are asked in one request, by their name, or their email address without one, or the start of their id when they may not be read', async () => {
  const fetch = stubFetch(200, {
    profiles: [
      { userId: alice, email: 'alice@example.com', firstName: 'Alice', lastName: 'Liddell' },
      { userId: bob, email: 'bob@example.com', firstName: '', lastName: '' },
    ],
  })
  render(
    <>
      <User userId={alice} />
      <User userId={bob} />
      <User userId={carol} />
    </>,
  )
  expect(await screen.findByText('Alice Liddell')).toBeTruthy()
  expect(screen.getByText('bob@example.com')).toBeTruthy()
  expect(screen.getByText('ca401000')).toBeTruthy()
  expect(requests(fetch)).toEqual([`GET /v1/users?userId=${alice}&userId=${bob}&userId=${carol}`])
})

const liddell = { userId: alice, email: 'alice@example.com', firstName: 'Alice', lastName: 'Liddell' }
const kingsleigh = { ...liddell, lastName: 'Kingsleigh' }
const settled = () => new Promise((resolve) => setTimeout(resolve))

test('a profile already read is not asked again, and a changed one shows at once', async () => {
  const fetch = stubFetch(200, { profiles: [liddell] })
  render(<User userId={alice} />)
  expect(await screen.findByText('Alice Liddell')).toBeTruthy()
  cleanup()
  render(<User userId={alice} />)
  showProfile({ userId: alice, email: 'alice@example.com', firstName: 'Alice', lastName: '' })
  expect(await screen.findByText('Alice')).toBeTruthy()
  await settled()
  expect(fetch).toHaveBeenCalledTimes(1)
})

test('a read under way when another user signs in brings them nothing, and they ask again', async () => {
  const first = Promise.withResolvers<Response>()
  const fetch = vi.fn(async (_path: string, _init?: RequestInit) => (fetch.mock.calls.length === 1 ? first.promise : Response.json({ profiles: [] })))
  vi.stubGlobal('fetch', fetch)
  render(<User userId={alice} />)
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  forgetProfiles()
  first.resolve(Response.json({ profiles: [liddell] }))
  cleanup()
  render(<User userId={alice} />)
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  await settled()
  expect(screen.getByText('a11ce000')).toBeTruthy()
})

test('a read that started before a name was saved does not bring the old name back', async () => {
  const answer = Promise.withResolvers<Response>()
  const fetch = vi.fn((_path: string, _init?: RequestInit) => answer.promise)
  vi.stubGlobal('fetch', fetch)
  render(<User userId={alice} />)
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  showProfile(kingsleigh)
  expect(await screen.findByText('Alice Kingsleigh')).toBeTruthy()
  answer.resolve(Response.json({ profiles: [liddell] }))
  await settled()
  expect(screen.getByText('Alice Kingsleigh')).toBeTruthy()
})

test('the own profile read before a name was saved does not bring the old name back either', async () => {
  const me = Promise.withResolvers<Response>()
  vi.stubGlobal('fetch', (path: string) => (path === '/v1/users/me' ? me.promise : new Promise(() => {})))
  function Me() {
    const id = useMe()
    return id ? <User userId={id} /> : null
  }
  render(<Me />)
  showProfile(kingsleigh)
  me.resolve(Response.json(liddell))
  expect(await screen.findByText('Alice Kingsleigh')).toBeTruthy()
  await settled()
  expect(screen.getByText('Alice Kingsleigh')).toBeTruthy()
})

test('where two users with the same name must be told apart, a user with a name shows their email address too', async () => {
  stubFetch(200, { profiles: [liddell, { userId: bob, email: 'bob@example.com', firstName: '', lastName: '' }] })
  render(
    <>
      <User userId={alice} withEmail />
      <User userId={bob} withEmail />
      <User userId={alice} />
    </>,
  )
  expect(await screen.findByText('Alice Liddell (alice@example.com)')).toBeTruthy()
  expect(screen.getByText('bob@example.com')).toBeTruthy()
  expect(screen.getByText('Alice Liddell').closest('.user')?.getAttribute('title')).toBe('Alice Liddell (alice@example.com)')
})

test('a user whom the reader may not read is asked again when shown again', async () => {
  const fetch = stubFetch(200, { profiles: [] })
  render(<User userId={carol} />)
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  cleanup()
  render(<User userId={carol} />)
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
})

test.each([
  ['sign-in', () => signIn({ request: form({ email: 'bob@example.com', password: 'password123' }) })],
  ['sign-out', () => profileAction({ request: form({ intent: 'sign-out' }) })],
  ['registration', () => signUp({ request: form({ email: 'bob@example.com', password: 'password123' }) })],
])('a %s forgets the profiles that the user before read', async (_, enter) => {
  showProfile({ userId: alice, email: 'alice@example.com', firstName: 'Alice', lastName: '' })
  stubFetch(200, { workspaces: [{ workspaceId: 'w1' }] }).mockResolvedValueOnce(new Response(null, { status: 204 }))
  await enter().catch(() => {})
  const fetch = stubFetch(200, { profiles: [] })
  render(<User userId={alice} />)
  expect(screen.getByText('a11ce000')).toBeTruthy()
  await vi.waitFor(() => expect(requests(fetch)).toEqual([`GET /v1/users?userId=${alice}`]))
})

test('without an answer of Account, the own id is the one a page told, until the next sign-in', async () => {
  vi.stubGlobal('fetch', (path: string) => Promise.resolve(path === '/v1/users/me' ? new Response(null, { status: 404 }) : Response.json({ profiles: [] })))
  function Me() {
    const id = useMe()
    return id ? <User userId={id} /> : null
  }
  render(<Me />)
  act(() => sawMe(alice))
  expect(await screen.findByText('a11ce000')).toBeTruthy()
  act(() => forgetProfiles())
  expect(screen.queryByText('a11ce000')).toBeNull()
})
