import { expect, test, vi } from 'vitest'
import { requests, stubFetch } from './testing'
import { outline, PageTree } from './pageTree'

const root = { pageId: 'r', title: '' }

test('the outline goes from the root page down, each level by the title it shows, and leaves out the pages that do not reach the root page', () => {
  const pages = [
    { pageId: 'b', parentId: 'r', title: 'Teaching' },
    // Its parent is deleted already, and the cascade has not reached it yet
    { pageId: 'orphan', parentId: 'gone', title: 'Old notes' },
    { pageId: 'a2', parentId: 'a', title: 'Trial 2' },
    root,
    { pageId: 'a', parentId: 'r', title: 'Experiments', icon: 'FlaskConical' },
    { pageId: 'a1', parentId: 'a', title: 'Trial 1', icon: 'NotAnIconOfTheClient' },
    { pageId: 'c', parentId: 'r', title: '' },
  ]
  expect(outline(pages)).toEqual({
    pageId: 'r',
    title: '',
    children: [
      {
        pageId: 'a',
        title: 'Experiments',
        icon: 'FlaskConical',
        children: [
          { pageId: 'a1', title: 'Trial 1', children: [] },
          { pageId: 'a2', title: 'Trial 2', children: [] },
        ],
      },
      { pageId: 'b', title: 'Teaching', children: [] },
      // Shown as Untitled
      { pageId: 'c', title: '', children: [] },
    ],
  })
  expect(outline([{ pageId: 'a', parentId: 'r', title: 'Experiments' }])).toBeUndefined()
})

test('a chain of nested pages as long as a workspace may hold reaches the outline whole', () => {
  const chain = Array.from({ length: 10_000 }, (_, i) => ({ pageId: `p${i}`, ...(i > 0 && { parentId: `p${i - 1}` }), title: `${i}` }))
  let node = outline(chain)
  let depth = 0
  while (node?.children[0]) {
    node = node.children[0]
    depth++
  }
  expect(depth).toBe(9_999)
})

test('each read of the tree is a request of its own, and an answer older than the one the tree holds is dropped', async () => {
  const answers = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
  const fetch = vi.fn((_path: string, _init?: RequestInit) => answers[fetch.mock.calls.length - 1]!.promise)
  vi.stubGlobal('fetch', fetch)
  const tree = new PageTree('w1')
  const changed = vi.fn()
  tree.subscribe(changed)
  const sub = { pageId: 's', parentId: 'r', title: 'Experiments' }

  const first = tree.refresh()
  const second = tree.refresh()
  const third = tree.refresh()
  expect(requests(fetch)).toEqual(Array(3).fill('GET /v1/workspaces/w1/pages'))
  answers[1]!.resolve(Response.json({ pages: [root, sub] }))
  await second
  expect(tree.pages).toEqual([root, sub])
  // Read before the sub-page was created
  answers[0]!.resolve(Response.json({ pages: [root] }))
  await first
  expect(tree.pages).toEqual([root, sub])
  // Read after it was deleted
  answers[2]!.resolve(Response.json({ pages: [root] }))
  await third
  expect(tree.pages).toEqual([root])
  expect(changed).toHaveBeenCalledTimes(2)
})

test('a read that fails leaves the tree as it was, and one that finds the user may not read it says so until a read succeeds', async () => {
  stubFetch(200, { pages: [root] })
  const tree = new PageTree('w1')
  await tree.refresh()

  stubFetch(503, { title: 'Service Unavailable', status: 503 })
  await tree.refresh()
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))))
  await tree.refresh()
  expect([tree.pages, tree.lost]).toEqual([[root], false])

  stubFetch(404, { title: 'Not Found', status: 404 })
  await tree.refresh()
  expect([tree.pages, tree.lost]).toEqual([[root], true])
  // The sign-in expired
  stubFetch(401, { title: 'Unauthorized', status: 401 })
  await tree.refresh()
  expect(tree.lost).toBe(true)

  stubFetch(200, { pages: [root] })
  await tree.refresh()
  expect(tree.lost).toBe(false)
})

test('setMetadata saves the metadata, updates the copy once Editing answers, and drops reads started before that answer', async () => {
  const cover = 'https://images.test/cover.png'
  const sub = { pageId: 's', parentId: 'r', title: 'Experiments' }
  const firstRead = Promise.withResolvers<Response>()
  const save = Promise.withResolvers<Response>()
  const secondRead = Promise.withResolvers<Response>()
  let reads = 0
  const calls: [string, string, unknown][] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      calls.push([method, path, init?.body ? JSON.parse(String(init.body)) : undefined])
      if (method === 'PUT') {
        return save.promise
      }
      reads++
      if (reads === 1) {
        return Promise.resolve(Response.json({ pages: [root, sub] }))
      }
      return reads === 2 ? firstRead.promise : secondRead.promise
    }),
  )

  const tree = new PageTree('w1')
  await tree.refresh()
  expect(tree.page('s')).toEqual(sub)
  expect(tree.page('missing')).toBeUndefined()

  const changed = vi.fn()
  tree.subscribe(changed)

  // Read started before the change is answered
  const stale = tree.refresh()
  const saving = tree.setMetadata('s', { title: 'Lab notebook', icon: 'FlaskConical', cover })
  // Not written into the copy before Editing answers, while pending exposes the in-flight draft
  expect(tree.page('s')).toEqual(sub)
  expect(tree.pending('s')).toEqual({ title: 'Lab notebook', icon: 'FlaskConical', cover })
  expect(changed).toHaveBeenCalledTimes(1)

  save.resolve(new Response(null, { status: 204 }))
  await saving
  const updated = { pageId: 's', parentId: 'r', title: 'Lab notebook', icon: 'FlaskConical', cover }
  expect(tree.page('s')).toEqual(updated)
  expect(tree.pending('s')).toBeUndefined()
  expect(tree.pages).toEqual([root, updated])
  expect(changed).toHaveBeenCalledTimes(2)

  // The earlier read answers with the old title and is dropped
  firstRead.resolve(Response.json({ pages: [root, sub] }))
  await stale
  expect(tree.page('s')).toEqual(updated)
  expect(changed).toHaveBeenCalledTimes(2)

  // A read started after the answer replaces the copy
  const newer = { pageId: 's', parentId: 'r', title: 'Renamed by Bob' }
  const fresh = tree.refresh()
  secondRead.resolve(Response.json({ pages: [root, newer] }))
  await fresh
  expect(tree.page('s')).toEqual(newer)
  expect(changed).toHaveBeenCalledTimes(3)
  expect(calls).toEqual([
    ['GET', '/v1/workspaces/w1/pages', undefined],
    ['GET', '/v1/workspaces/w1/pages', undefined],
    ['PUT', '/v1/pages/s/metadata', { title: 'Lab notebook', icon: 'FlaskConical', cover }],
    ['GET', '/v1/workspaces/w1/pages', undefined],
  ])
})

test('setMetadata on the root page keeps it as the root of the outline', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_path: string, init?: RequestInit) =>
      init?.method === 'PUT' ? new Response(null, { status: 204 }) : Response.json({ pages: [root, { pageId: 's', parentId: 'r', title: 'Experiments' }] }),
    ),
  )
  const tree = new PageTree('w1')
  await tree.refresh()
  await tree.setMetadata('r', { title: 'Research', icon: 'House' })
  expect(outline(tree.pages!)).toEqual({
    pageId: 'r',
    title: 'Research',
    icon: 'House',
    children: [{ pageId: 's', title: 'Experiments', children: [] }],
  })
})

test('setMetadata removes omitted icon and cover, and applies on top of a read that answered before it', async () => {
  const cover = 'https://images.test/cover.png'
  const sub = { pageId: 's', parentId: 'r', title: 'Experiments', icon: 'FlaskConical', cover }
  const other = { pageId: 'o', parentId: 'r', title: 'Notes' }
  const save = Promise.withResolvers<Response>()
  let reads = 0
  const bodies: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((_path: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        bodies.push(JSON.parse(String(init.body)))
        return save.promise
      }
      reads++
      return Promise.resolve(Response.json({ pages: reads === 1 ? [root, sub] : [root, sub, other] }))
    }),
  )

  const tree = new PageTree('w1')
  await tree.refresh()
  const saving = tree.setMetadata('s', { title: 'Experiments', icon: undefined, cover: undefined })
  // A read finishes while the save is still in flight, bringing another page
  await tree.refresh()
  expect(tree.pages).toEqual([root, sub, other])

  save.resolve(new Response(null, { status: 204 }))
  await saving
  expect(bodies).toEqual([{ title: 'Experiments' }])
  expect(tree.pages).toEqual([root, { pageId: 's', parentId: 'r', title: 'Experiments' }, other])
})

test('concurrent saves on the same page go one at a time and coalesce intermediate changes', async () => {
  const sub = { pageId: 's', parentId: 'r', title: '' }
  const puts = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
  const sent: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((_path: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        sent.push(JSON.parse(String(init.body)))
        return puts[sent.length - 1]!.promise
      }
      return Promise.resolve(Response.json({ pages: [root, sub] }))
    }),
  )

  const tree = new PageTree('w1')
  await tree.refresh()
  const first = tree.setMetadata('s', { title: 'L' })
  const second = tree.setMetadata('s', { title: 'La' })
  const third = tree.setMetadata('s', { title: 'Lab', icon: 'Star' })
  expect(sent).toEqual([{ title: 'L' }])

  puts[0]!.resolve(new Response(null, { status: 204 }))
  await first
  expect(tree.page('s')).toEqual({ pageId: 's', parentId: 'r', title: 'L' })
  expect(sent).toEqual([{ title: 'L' }, { title: 'Lab', icon: 'Star' }])

  puts[1]!.resolve(new Response(null, { status: 204 }))
  await Promise.all([second, third])
  expect(tree.page('s')).toEqual({ pageId: 's', parentId: 'r', title: 'Lab', icon: 'Star' })
})

test('a failed save leaves the copy unchanged and lets a queued change go on; a 401 marks the tree lost', async () => {
  const sub = { pageId: 's', parentId: 'r', title: 'Experiments' }
  const firstPut = Promise.withResolvers<Response>()
  const secondPut = Promise.withResolvers<Response>()
  let puts = 0
  vi.stubGlobal(
    'fetch',
    vi.fn((_path: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') {
        return Promise.resolve(Response.json({ pages: [root, sub] }))
      }
      puts++
      if (puts === 1) return firstPut.promise
      if (puts === 2) return secondPut.promise
      return Promise.resolve(Response.json({ title: 'Unauthorized', status: 401 }, { status: 401, headers: { 'Content-Type': 'application/problem+json' } }))
    }),
  )

  const tree = new PageTree('w1')
  await tree.refresh()
  const bad = tree.setMetadata('s', { title: 'Experiments', cover: 'ftp://bad.example/cover.png' })
  const good = tree.setMetadata('s', { title: 'Lab notebook' })

  firstPut.resolve(Response.json({ title: 'Bad Request', status: 400, detail: 'invalid cover' }, { status: 400, headers: { 'Content-Type': 'application/problem+json' } }))
  await expect(bad).rejects.toThrow('invalid cover')
  expect([tree.page('s'), tree.lost]).toEqual([sub, false])

  secondPut.resolve(new Response(null, { status: 204 }))
  await good
  expect(tree.page('s')).toEqual({ pageId: 's', parentId: 'r', title: 'Lab notebook' })

  const expired = tree.setMetadata('s', { title: 'After sign-out' }).catch((e: unknown) => e)
  expect((await expired) instanceof Response).toBe(true)
  expect(tree.lost).toBe(true)
  expect(tree.page('s')).toEqual({ pageId: 's', parentId: 'r', title: 'Lab notebook' })
})

test('a delayed 204 from setMetadata neither clears access loss reported by a newer read nor drops a 404 from an in-flight read', async () => {
  const sub = { pageId: 's', parentId: 'r', title: 'Experiments' }
  const firstPut = Promise.withResolvers<Response>()
  const secondPut = Promise.withResolvers<Response>()
  const late404 = Promise.withResolvers<Response>()
  let reads = 0
  let puts = 0
  vi.stubGlobal(
    'fetch',
    vi.fn((_path: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        puts++
        return puts === 1 ? firstPut.promise : secondPut.promise
      }
      reads++
      if (reads === 1 || reads === 3) return Promise.resolve(Response.json({ pages: [root, sub] }))
      if (reads === 2) return Promise.resolve(Response.json({ title: 'Not Found', status: 404 }, { status: 404, headers: { 'Content-Type': 'application/problem+json' } }))
      return late404.promise
    }),
  )

  const tree = new PageTree('w1')
  await tree.refresh()
  const saving1 = tree.setMetadata('s', { title: 'Before revocation' })
  // Newer read reports 404 (access lost) before the earlier PUT answers
  await tree.refresh()
  expect(tree.lost).toBe(true)

  firstPut.resolve(new Response(null, { status: 204 }))
  await saving1
  expect(tree.lost).toBe(true)

  // A successful read clears lost
  await tree.refresh()
  expect(tree.lost).toBe(false)

  // Delayed 204 arrives just before an in-flight read returns 404
  const saving2 = tree.setMetadata('s', { title: 'Before second revocation' })
  const failingRead = tree.refresh()
  secondPut.resolve(new Response(null, { status: 204 }))
  await saving2
  late404.resolve(Response.json({ title: 'Not Found', status: 404 }, { status: 404, headers: { 'Content-Type': 'application/problem+json' } }))
  await failingRead
  expect(tree.lost).toBe(true)
})

test('reopening a workspace shares the per-page write queue, pending draft and acknowledgements with the new PageTree', async () => {
  const sub = { pageId: 's', parentId: 'r', title: 'Initial' }
  const firstPut = Promise.withResolvers<Response>()
  const secondPut = Promise.withResolvers<Response>()
  const sent: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((_path: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        sent.push(JSON.parse(String(init.body)))
        return sent.length === 1 ? firstPut.promise : secondPut.promise
      }
      return Promise.resolve(Response.json({ pages: [root, sub] }))
    }),
  )

  const firstTree = new PageTree('w1')
  await firstTree.refresh()
  const firstSave = firstTree.setMetadata('s', { title: 'Older edit' })

  // User switches away and returns to w1 with a fresh PageTree while firstSave is still in flight
  const secondTree = new PageTree('w1')
  await secondTree.refresh()
  expect(secondTree.pending('s')).toEqual({ title: 'Older edit' })

  const secondSave = secondTree.setMetadata('s', { title: 'Newer edit' })
  // Second PUT waits behind firstSave instead of racing it
  expect(sent).toEqual([{ title: 'Older edit' }])

  firstPut.resolve(new Response(null, { status: 204 }))
  await firstSave
  expect(secondTree.page('s')).toEqual({ pageId: 's', parentId: 'r', title: 'Older edit' })
  expect(sent).toEqual([{ title: 'Older edit' }, { title: 'Newer edit' }])

  secondPut.resolve(new Response(null, { status: 204 }))
  await secondSave
  expect(secondTree.page('s')).toEqual({ pageId: 's', parentId: 'r', title: 'Newer edit' })
  expect(secondTree.pending('s')).toBeUndefined()
})

test('a read that a newer one overtook reports applied when the newer one brought its pages, and stale when a save discarded them', async () => {
  const answers = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>(), Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
  const fetch = vi.fn((path: string, _init?: RequestInit) =>
    path.endsWith('/metadata') ? Promise.resolve(new Response(null, { status: 204 })) : answers[fetch.mock.calls.filter(([p]) => !p.endsWith('/metadata')).length - 1]!.promise,
  )
  vi.stubGlobal('fetch', fetch)
  const tree = new PageTree('w1')

  const older = tree.refresh()
  const newer = tree.refresh()
  answers[1]!.resolve(Response.json({ pages: [root] }))
  expect(await newer).toBe('applied')
  answers[0]!.resolve(Response.json({ pages: [root] }))
  expect(await older).toBe('applied')

  const overtaken = tree.refresh()
  const discarded = tree.refresh()
  tree.setMetadata('r', { title: 'Research' })
  await vi.waitFor(() => expect(tree.page('r')?.title).toBe('Research'))
  answers[3]!.resolve(Response.json({ pages: [root] }))
  expect(await discarded).toBe('stale')
  answers[2]!.resolve(Response.json({ pages: [root] }))
  expect(await overtaken).toBe('stale')
})

test('an older 200 read arriving after a newer 404 read is dropped whole and does not overwrite the cached tree', async () => {
  const stale = Promise.withResolvers<Response>()
  const sub = { pageId: 's', parentId: 'r', title: 'Current' }
  const older = { pageId: 's', parentId: 'r', title: 'Older' }
  let reads = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      reads++
      if (reads === 1) return Promise.resolve(Response.json({ pages: [root, sub] }))
      if (reads === 2) return stale.promise
      return Promise.resolve(Response.json({ title: 'Not Found', status: 404 }, { status: 404, headers: { 'Content-Type': 'application/problem+json' } }))
    }),
  )

  const tree = new PageTree('w1')
  expect(await tree.refresh()).toBe('applied')

  const second = tree.refresh()
  const third = tree.refresh()
  expect(await third).toBe('failed')
  expect(tree.lost).toBe(true)

  stale.resolve(Response.json({ pages: [root, older] }))
  expect(await second).toBe('failed')
  expect(tree.lost).toBe(true)
  expect(tree.page('s')).toEqual(sub)
})

test('a failed save retains its error across tree reads until cleared or edited again, and a superseded failure sets none', async () => {
  const sub = { pageId: 's', parentId: 'r', title: 'Experiments' }
  const firstPut = Promise.withResolvers<Response>()
  const secondPut = Promise.withResolvers<Response>()
  let puts = 0
  vi.stubGlobal(
    'fetch',
    vi.fn((_path: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') return Promise.resolve(Response.json({ pages: [root, sub] }))
      puts++
      if (puts === 1) return firstPut.promise
      if (puts === 2) return secondPut.promise
      return Promise.resolve(Response.json({ title: 'Forbidden', status: 403, detail: 'read-only' }, { status: 403, headers: { 'Content-Type': 'application/problem+json' } }))
    }),
  )

  const tree = new PageTree('w1')
  await tree.refresh()
  const bad = tree.setMetadata('s', { title: 'Bad' })
  const good = tree.setMetadata('s', { title: 'Good' })
  firstPut.resolve(Response.json({ title: 'Bad Request', status: 400, detail: 'invalid' }, { status: 400, headers: { 'Content-Type': 'application/problem+json' } }))
  await expect(bad).rejects.toThrow('invalid')
  // Superseded by queued good save: no error recorded
  expect(tree.error('s')).toBeUndefined()

  secondPut.resolve(new Response(null, { status: 204 }))
  await good
  expect(tree.error('s')).toBeUndefined()

  await expect(tree.setMetadata('s', { title: 'Refused' })).rejects.toThrow('read-only')
  expect(tree.error('s')).toBe('read-only')

  // Retained across tree reads so a reopened view can show the alert
  await tree.refresh()
  expect(tree.error('s')).toBe('read-only')

  tree.clearError('s')
  expect(tree.error('s')).toBeUndefined()
})

test('refresh reports stale when a save answered while the read was in flight, and lookups match UUIDs in any case', async () => {
  const upper = 'CAFE0000-0000-4000-8000-000000000001'
  const lower = upper.toLowerCase()
  const sub = { pageId: lower, parentId: 'r', title: 'Old' }
  const read = Promise.withResolvers<Response>()
  let reads = 0
  const paths: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        paths.push(path)
        return Promise.resolve(new Response(null, { status: 204 }))
      }
      reads++
      return reads === 1 ? Promise.resolve(Response.json({ pages: [root, sub] })) : read.promise
    }),
  )

  const tree = new PageTree('w1')
  expect(await tree.refresh()).toBe('applied')
  expect(tree.page(upper)).toEqual(sub)

  const stale = tree.refresh()
  await tree.setMetadata(upper, { title: 'New' })
  read.resolve(Response.json({ pages: [root, sub] }))
  expect(await stale).toBe('stale')
  expect(tree.page(upper)).toEqual({ pageId: lower, parentId: 'r', title: 'New' })
  expect(paths).toEqual([`/v1/pages/${lower}/metadata`])
})

test('refreshUntilGone reads the tree again until the deleted page leaves it, and gives up after its tries', async () => {
  const sub = { pageId: 's', parentId: 'r', title: 'Notes' }
  const tree = new PageTree('w-gone')
  stubFetch(200, { pages: [root, sub] })
  await tree.refresh()
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ pages: [root, sub] }))
    .mockResolvedValueOnce(Response.json({ pages: [root] }))
  vi.stubGlobal('fetch', fetch)
  await tree.refreshUntilGone('s', { every: 0 })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(tree.page('s')).toBeUndefined()

  stubFetch(200, { pages: [root, sub] })
  await tree.refresh()
  const stuck = stubFetch(200, { pages: [root, sub] })
  await tree.refreshUntilGone('s', { tries: 3, every: 0 })
  expect(stuck).toHaveBeenCalledTimes(3)
})
