import { expect, test } from 'vitest'
import { form, redirectedTo, requests, stubFetch } from '../testing'
import { signUp } from './SignUp'

const credentials = { email: 'alice@example.com', password: 'password123' }

test('a registration sends the first and last name, if given, and signs in with the credentials alone', async () => {
  const fetch = stubFetch(200, { workspaces: [{ workspaceId: 'first' }] })
    .mockResolvedValueOnce(Response.json({ userId: 'u1' }, { status: 201 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  await signUp({ request: form({ ...credentials, firstName: ' Alice ', lastName: '' }) })
  expect(fetch.mock.calls.slice(0, 2).map(([, init]) => init?.body)).toEqual([
    JSON.stringify({ ...credentials, firstName: ' Alice ', lastName: '' }),
    JSON.stringify(credentials),
  ])
})

test('a registration signs the new user in and opens the directory (US-01)', async () => {
  const fetch = stubFetch(200, { workspaces: [{ workspaceId: 'first' }] })
    .mockResolvedValueOnce(Response.json({ userId: 'u1' }, { status: 201 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ workspaces: [] }))
  expect(await redirectedTo(signUp({ request: form(credentials) }))).toBe('/workspaces/first')
  expect(requests(fetch)).toEqual(['POST /v1/users', 'POST /v1/sessions', 'GET /v1/directory', 'GET /v1/directory'])
  expect(fetch.mock.calls.slice(0, 2).map(([, init]) => init?.body)).toEqual([
    JSON.stringify({ ...credentials, firstName: '', lastName: '' }),
    JSON.stringify(credentials),
  ])
})

test('an email address already in use stays on the form with its problem', async () => {
  stubFetch(409, { title: 'Conflict', status: 409, detail: 'The email address is already in use' })
  expect(await signUp({ request: form(credentials) })).toBe('The email address is already in use')
})
