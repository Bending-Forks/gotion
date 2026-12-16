import { readFile } from 'node:fs/promises'
import { strFromU8, unzipSync } from 'fflate'
import { acknowledged, cursor, editor, expect, submits, test, user, workspace, write } from './clients.mjs'

async function title(page, value) {
  const saved = page.waitForResponse('**/v1/pages/*/metadata')
  await page.getByRole('textbox', { name: 'Title' }).fill(value)
  expect((await saved).ok()).toBe(true)
}

// Insert a page block between two paragraphs and open its new page once Editing has created it.
async function subPageAfter(client, paragraph) {
  const { page } = client
  await cursor(client, paragraph)
  await page.keyboard.press('Enter')
  await page.keyboard.type('/Page')
  await page.getByRole('option', { name: /^Page/ }).click()
  const block = editor(page).locator('a.page-block').filter({ hasText: 'Untitled' })
  const path = await block.getAttribute('href')
  const subPage = path.split('/').at(-1)
  await submits(client, { content: { type: 'pageBlock', subPage } })
  await acknowledged(client)
  await block.click()
  await expect(page).toHaveURL(path)
  await expect(editor(page)).toHaveAttribute('contenteditable', 'true')
  return subPage
}

test('an Admin downloads a workspace and follows links offline through pages with the same title', async ({ open }) => {
  const admin = await user('admin')
  const member = await user('editor')
  const { workspaceId, path, root } = await workspace(admin, [[member, 'Editor']])
  const client = await open(admin, path)
  const { page } = client
  await title(page, 'Index')
  await write([client], ['First', 'Second', 'End'])
  const first = await subPageAfter(client, 'First')
  await title(page, 'Notes')
  await write([client], ['Inside', 'Below'])
  const nested = await subPageAfter(client, 'Inside')

  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Index' }).click()
  await expect(editor(page).locator('a.page-block')).toHaveText('Notes')
  const second = await subPageAfter(client, 'Second')
  await title(page, 'Notes')
  await write([client], ['Other'])

  await page.getByRole('link', { name: 'Settings' }).click()
  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download Markdown' }).click()
  const download = await downloading
  expect(download.suggestedFilename()).toBe(`workspace-${workspaceId}.zip`)
  const files = unzipSync(await readFile(await download.path()))
  expect(Object.keys(files).sort()).toEqual([root, first, second, nested].map((id) => `${id}.md`).sort())

  // Resolve each relative target against only the extracted files, without contacting Gotion.
  const read = (file) => strFromU8(files[file]).trim().split(/\n+/)
  const follow = (line) => read(line.match(/^\[.+\]\((.+)\)$/)[1])
  const index = read(`${root}.md`)
  expect(index).toEqual(['# Index', 'First', `[Notes](${first}.md)`, 'Second', `[Notes](${second}.md)`, 'End'])
  const notes = follow(index[2])
  expect(notes).toEqual(['# Notes', 'Inside', `[Untitled](${nested}.md)`, 'Below'])
  expect(follow(notes[2])).toEqual(['# Untitled'])
  expect(follow(index[4])).toEqual(['# Notes', 'Other'])

  const other = await open(member, path)
  await other.page.getByRole('link', { name: 'Settings' }).click()
  await expect(other.page.getByRole('heading', { name: 'Settings' })).toBeVisible()
  await expect(other.page.getByRole('button', { name: 'Download Markdown' })).toHaveCount(0)
  const response = await other.page.request.get(`/v1/workspaces/${workspaceId}/export`)
  expect(response.status()).toBe(403)
})
