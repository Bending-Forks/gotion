// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { signUp } from '../routes/SignUp'
import { signIn } from '../routes/SignIn'
import { form, requests, stubFetch } from '../testing'
import { showProfile } from '../profiles'
import { User } from './User'

afterEach(cleanup)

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

test('a profile already read is not asked again, and a changed one shows at once', async () => {
  const fetch = stubFetch(200, { profiles: [] })
  render(<User userId={alice} />)
  expect(await screen.findByText('Alice Liddell')).toBeTruthy()
  showProfile({ userId: alice, email: 'alice@example.com', firstName: 'Alice', lastName: '' })
  expect(await screen.findByText('Alice')).toBeTruthy()
  await new Promise((resolve) => setTimeout(resolve))
  expect(fetch).not.toHaveBeenCalled()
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
