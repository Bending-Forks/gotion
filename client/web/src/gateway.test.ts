// The client's dev server against the fake gateway, through the same proxy a developer uses
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { createServer, type ViteDevServer } from 'vite'
// @ts-expect-error: a plain ES module with no type declarations
import { server as gateway } from '../fake-gateway.mjs'
import type { Directory } from './api/types'

let vite: ViteDevServer
let origin: string

beforeAll(async () => {
  // 127.0.0.1 rather than localhost: on macOS localhost resolves to ::1 first, and a busy runner can miss the 250 ms Node.js gives that attempt before it falls back
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve))
  process.env.GOTION_GATEWAY = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`
  vite = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), server: { host: '127.0.0.1', port: 0 }, logLevel: 'silent' })
  await vite.listen()
  origin = vite.resolvedUrls!.local[0]!.replace(/\/$/, '')
})

afterAll(async () => {
  await vite.close()
  gateway.close()
})

const alice = { email: 'alice@example.com', password: 'password123' }
const product = '0b4f3c1e-0000-4000-8000-000000000002'

const post = (path: string, body?: unknown, cookie = '') =>
  fetch(`${origin}${path}`, { method: 'POST', headers: { cookie }, body: JSON.stringify(body) })
const directory = async (cookie: string): Promise<Directory> =>
  (await fetch(`${origin}/v1/directory`, { headers: { cookie } })).json()

// Signs Alice in and returns the cookie that carries her token
const signIn = async () => (await post('/v1/sessions', alice)).headers.get('set-cookie')!.split(';')[0]!

test('the directory needs the sign-in, which sets the token cookie', async () => {
  expect((await fetch(`${origin}/v1/directory`)).status).toBe(401)
  expect((await post('/v1/sessions', { ...alice, password: 'nope' })).status).toBe(401)

  const signedIn = await post('/v1/sessions', alice)
  expect(signedIn.status).toBe(204)
  expect(signedIn.headers.get('set-cookie')).toMatch(/HttpOnly; Secure; SameSite=Strict/)
  expect((await directory(await signIn())).workspaces).toHaveLength(2)
})

test('signing out expires the sign-in cookie', async () => {
  const cookie = await signIn()
  const response = await fetch(`${origin}/v1/sessions`, { method: 'DELETE', headers: { cookie } })
  expect(response.status).toBe(204)
  const expired = response.headers.get('set-cookie')
  expect(expired).toMatch(/^__Host-gotion-token=;/)
  expect(expired).toContain('Path=/')
  expect(expired).toContain('Max-Age=0')
})

test('opening a workspace makes it the main one, as Account does', async () => {
  const cookie = await signIn()
  expect((await post(`/v1/workspaces/${product}/open`, undefined, cookie)).status).toBe(204)
  const { workspaces } = await directory(cookie)
  expect(workspaces.filter((w) => w.main).map((w) => w.workspaceId)).toEqual([product])
})

test('opening a workspace the user is not a member of answers 404, as Account does', async () => {
  const cookie = await signIn()
  expect((await post('/v1/workspaces/00000000-0000-4000-8000-000000000000/open', undefined, cookie)).status).toBe(404)
})

test('a registered user can sign in, and an email address registers only once (US-01)', async () => {
  const carol = { email: 'carol@example.com', password: 'secret123' }
  expect((await post('/v1/users', carol)).status).toBe(201)
  expect((await post('/v1/users', carol)).status).toBe(409)
  expect((await post('/v1/sessions', carol)).status).toBe(204)
})

test('a new workspace has its creator as its only Admin, who renames it and invites a registered user (US-02, US-03)', async () => {
  const cookie = await signIn()
  const { workspaceId } = await (await post('/v1/workspaces', { name: 'Research' }, cookie)).json()
  const path = `/v1/workspaces/${workspaceId}`
  const send = (method: string, rest: string, body?: unknown) =>
    fetch(`${origin}${path}${rest}`, { method, headers: { cookie }, body: JSON.stringify(body) })
  expect((await send('PATCH', '', { name: 'Lab notes' })).status).toBe(204)
  expect((await directory(cookie)).workspaces.find((w) => w.workspaceId === workspaceId)).toMatchObject({ name: 'Lab notes', role: 'Admin' })
  expect((await send('POST', '/invitations', { email: 'nobody@example.com', role: 'Editor' })).status).toBe(422)
  expect((await send('POST', '/invitations', { email: 'carol@example.com', role: 'Viewer' })).status).toBe(201)
  expect((await (await send('GET', '/invitations')).json()).invitations).toMatchObject([{ role: 'Viewer' }])
  // The last Admin can neither leave nor give up the role
  expect((await send('POST', '/leave')).status).toBe(409)
  expect((await send('DELETE', '')).status).toBe(204)
  expect((await send('GET', '/members')).status).toBe(404)
})

test('the commands of an Admin are refused to an Editor, as Account and Membership refuse them', async () => {
  const cookie = await signIn()
  expect((await fetch(`${origin}/v1/workspaces/${product}`, { method: 'PATCH', headers: { cookie }, body: JSON.stringify({ name: 'Mine' }) })).status).toBe(403)
})

test('the client routes are served by the SPA', async () => {
  const page = await fetch(`${origin}/sign-in`)
  expect(page.status).toBe(200)
  expect(await page.text()).toContain('<div id="root"></div>')
})

test('a pending workspace opens only after its invitee accepts', async () => {
  const cookie = await signIn()
  const { inviteeId, workspaceId } = (await directory(cookie)).invitations![0]!
  const path = `/v1/workspaces/${workspaceId}`
  expect((await post(`${path}/open`, undefined, cookie)).status).toBe(404)
  expect((await post(`${path}/invitations/${inviteeId}/accept`, undefined, cookie)).status).toBe(204)
  const result = await directory(cookie)
  expect(result.invitations).toEqual([])
  expect(result.workspaces.find((w) => w.workspaceId === workspaceId)?.role).toBe('Viewer')
  expect((await post(`${path}/open`, undefined, cookie)).status).toBe(204)
})

test('the profile of the user is read and renamed, and the profiles of the others are read by their ids, as Account does', async () => {
  const cookie = await signIn()
  const me = await (await fetch(`${origin}/v1/users/me`, { headers: { cookie } })).json()
  expect(me).toMatchObject({ email: 'alice@example.com', firstName: 'Alice', lastName: 'Liddell' })
  const renamed = await fetch(`${origin}/v1/users/me`, { method: 'PUT', headers: { cookie }, body: JSON.stringify({ firstName: ' Alice ', lastName: '' }) })
  expect(await renamed.json()).toMatchObject({ firstName: 'Alice', lastName: '' })
  const { profiles } = await (await fetch(`${origin}/v1/users?userId=${me.userId}&userId=b0b00000-0000-4000-8000-000000000002`, { headers: { cookie } })).json()
  expect(profiles.map((p: { email: string }) => p.email)).toEqual(['alice@example.com', 'bob@example.com'])
})
