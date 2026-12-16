// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createRoutesStub } from 'react-router'
import { afterEach, expect, test } from 'vitest'
import { form, redirectedTo, requests, stubFetch } from '../testing'
import { profileAction, Profile, profile } from './Profile'

afterEach(cleanup)

const alice = { userId: 'a11ce000-0000-4000-8000-000000000001', email: 'alice@example.com', firstName: '', lastName: '' }

test('the profile reads the user from Account', async () => {
  const fetch = stubFetch(200, alice)
  expect(await profile()).toEqual(alice)
  expect(requests(fetch)).toEqual(['GET /v1/users/me'])
})

test('an Account older than the profiles gives no profile, rather than an error', async () => {
  stubFetch(404, { title: 'No such resource', status: 404 })
  expect(await profile()).toBeNull()
})

test('saving the name sends the first and last name', async () => {
  const fetch = stubFetch(200, { ...alice, firstName: 'Alice', lastName: 'Liddell' })
  expect(await profileAction({ request: form({ firstName: 'Alice', lastName: 'Liddell' }) })).toBeNull()
  expect(requests(fetch)).toEqual(['PUT /v1/users/me'])
  expect(fetch.mock.calls[0]![1]?.body).toBe(JSON.stringify({ firstName: 'Alice', lastName: 'Liddell' }))
})

test('a refused name shows its problem', async () => {
  stubFetch(400, { title: 'Bad Request', status: 400, detail: 'a first or last name must be at most 100 characters' })
  expect(await profileAction({ request: form({ firstName: 'x', lastName: '' }) })).toBe('a first or last name must be at most 100 characters')
})

test.each([alice, null])('signing out from the profile goes to sign-in without saving the name (profile %j)', async (me) => {
  const fetch = stubFetch(204)
  const Stub = createRoutesStub([
    { path: '/profile', Component: Profile, loader: () => me, action: profileAction, HydrateFallback: () => null },
    { path: '/sign-in', Component: () => <h1>Sign in</h1> },
  ])
  render(<Stub initialEntries={['/profile']} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
  expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy()
  expect(requests(fetch)).toEqual(['DELETE /v1/sessions'])
})

test('signing out after the session expired still goes to sign-in', async () => {
  const fetch = stubFetch(401, { title: 'Unauthorized', status: 401 })
  expect(await redirectedTo(profileAction({ request: form({ intent: 'sign-out' }) }))).toBe('/sign-in')
  expect(requests(fetch)).toEqual(['DELETE /v1/sessions'])
})

test('a failed sign-out shows the problem on the profile', async () => {
  const fetch = stubFetch(502, { title: 'Bad Gateway', status: 502 })
  expect(await profileAction({ request: form({ intent: 'sign-out' }) })).toBe('Bad Gateway')
  expect(requests(fetch)).toEqual(['DELETE /v1/sessions'])
})
