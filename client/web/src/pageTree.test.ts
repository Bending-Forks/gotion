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
