import { expect, test } from 'vitest'
import { form, requests, stubFetch } from '../testing'
import { changeName, profile } from './Profile'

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
  expect(await changeName({ request: form({ firstName: 'Alice', lastName: 'Liddell' }) })).toBeNull()
  expect(requests(fetch)).toEqual(['PUT /v1/users/me'])
  expect(fetch.mock.calls[0]![1]?.body).toBe(JSON.stringify({ firstName: 'Alice', lastName: 'Liddell' }))
})

test('a refused name shows its problem', async () => {
  stubFetch(400, { title: 'Bad Request', status: 400, detail: 'a first or last name must be at most 100 characters' })
  expect(await changeName({ request: form({ firstName: 'x', lastName: '' }) })).toBe('a first or last name must be at most 100 characters')
})
