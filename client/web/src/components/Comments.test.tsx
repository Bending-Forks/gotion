// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { forgetProfiles, showProfile } from '../profiles'
import { Comments, type Thread } from './Comments'

afterEach(() => {
  cleanup()
  forgetProfiles()
})

const bob = 'b0b00000-0000-4000-8000-000000000002'
const threads: Thread[] = [
  { pageId: 'p1', threadId: 't1', resolved: false, comments: [{ commentId: 'c1', authorId: bob, text: 'Can we check this?', mentions: [] }] },
  { pageId: 'p1', threadId: 't2', blockId: { replica: 1, counter: 1 }, resolved: true, comments: [{ commentId: 'c2', authorId: bob, text: 'Done', mentions: [bob] }] },
]

test('a page without threads says so, and with no handler offers no command', () => {
  render(<Comments threads={[]} />)
  expect(screen.getByText('No comments yet')).toBeTruthy()
  expect(screen.queryByRole('textbox')).toBeNull()
})

test('a thread shows its anchor, its comments and their mentions, and a resolved one takes no reply (US-09)', () => {
  render(<Comments threads={threads} onPost={() => {}} onResolve={() => {}} />)
  expect(screen.getByText('On the page')).toBeTruthy()
  expect(screen.getByText('On a block, resolved')).toBeTruthy()
  expect(screen.getByText('@b0b00000')).toBeTruthy()
  // One reply and one resolve for the open thread, plus the composer of a new thread
  expect(screen.getAllByRole('button', { name: 'Reply' })).toHaveLength(1)
  expect(screen.getAllByRole('button', { name: /Resolve/ })).toHaveLength(1)
  expect(screen.getAllByRole('button', { name: 'Comment' })).toHaveLength(1)
})

test('the members to mention show their email address after their name, so two with the same name are told apart', () => {
  const bob2 = 'b0b00000-0000-4000-8000-000000000003'
  showProfile({ userId: bob, email: 'bob@example.com', firstName: 'Bob', lastName: 'Smith' })
  showProfile({ userId: bob2, email: 'bob@example.org', firstName: 'Bob', lastName: 'Smith' })
  render(<Comments threads={[]} members={[bob, bob2]} onPost={() => {}} />)
  expect(screen.getByRole('option', { name: '@Bob Smith (bob@example.com)' })).toBeTruthy()
  expect(screen.getByRole('option', { name: '@Bob Smith (bob@example.org)' })).toBeTruthy()
})

test('a reply posts its text and its mention to its thread, and resolving names the thread', async () => {
  const onPost = vi.fn()
  const onResolve = vi.fn()
  render(<Comments threads={threads} members={[bob]} onPost={onPost} onResolve={onResolve} />)
  fireEvent.change(screen.getByRole('textbox', { name: 'Reply' }), { target: { value: 'Checked' } })
  fireEvent.change(screen.getAllByRole('combobox', { name: 'Mention' })[1]!, { target: { value: bob } })
  fireEvent.click(screen.getByRole('button', { name: 'Reply' }))
  await vi.waitFor(() => expect(onPost).toHaveBeenCalledWith({ threadId: 't1', text: 'Checked', mentions: [bob] }))
  fireEvent.click(screen.getByRole('button', { name: /Resolve/ }))
  expect(onResolve).toHaveBeenCalledWith('t1')
})
