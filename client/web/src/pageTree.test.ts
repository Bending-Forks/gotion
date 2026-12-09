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

test('the reads of the tree that overlap share one request, and a failed read leaves the tree as it was', async () => {
  const answer = Promise.withResolvers<Response>()
  const fetch = vi.fn((_path: string, _init?: RequestInit) => answer.promise)
  vi.stubGlobal('fetch', fetch)
  const tree = new PageTree('w1')
  const changed = vi.fn()
  tree.subscribe(changed)

  const first = tree.refresh()
  const second = tree.refresh()
  answer.resolve(Response.json({ pages: [root] }))
  await Promise.all([first, second])
  expect(tree.pages).toEqual([root])
  expect(changed).toHaveBeenCalledTimes(1)
  expect(requests(fetch)).toEqual(['GET /v1/workspaces/w1/pages'])

  stubFetch(503, { title: 'Service Unavailable', status: 503 })
  await tree.refresh()
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))))
  await tree.refresh()
  expect(tree.pages).toEqual([root])
  expect(changed).toHaveBeenCalledTimes(1)
})
