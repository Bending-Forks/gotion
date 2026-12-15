// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { forgetProfiles, showProfile } from '../profiles'
import { Threads, type Thread } from './Comments'

afterEach(() => {
  cleanup()
  forgetProfiles()
})

const bob = 'b0b00000-0000-4000-8000-000000000002'
const threads: Thread[] = [
  { pageId: 'p1', threadId: 't1', resolved: false, comments: [{ commentId: 'c1', authorId: bob, text: 'Can we check this?', mentions: [] }] },
  { pageId: 'p1', threadId: 't2', resolved: true, comments: [{ commentId: 'c2', authorId: bob, text: 'Done', mentions: [bob] }] },
]

test('without handlers the threads can be read but take no command', () => {
  render(<Threads label="Comments on the page" threads={threads} adding />)
  expect(screen.getByText('Can we check this?')).toBeTruthy()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
})

test('a thread shows its comments and their mentions, and a resolved one takes no reply (US-09)', () => {
  render(<Threads label="Comments on the page" threads={threads} onPost={() => {}} onResolve={() => {}} />)
  expect(screen.getByText('@b0b00000')).toBeTruthy()
  expect(screen.getByText('Resolved')).toBeTruthy()
  expect(screen.getAllByRole('button', { name: 'Reply' })).toHaveLength(1)
  expect(screen.getAllByRole('button', { name: 'Resolve' })).toHaveLength(1)
  // No new thread until the user adds a comment
  expect(screen.queryByRole('button', { name: 'Comment' })).toBeNull()
})

test('the members to mention show their email address after their name, so two with the same name are told apart', async () => {
  const bob2 = 'b0b00000-0000-4000-8000-000000000003'
  showProfile({ userId: bob, email: 'bob@example.com', firstName: 'Bob', lastName: 'Smith' })
  showProfile({ userId: bob2, email: 'bob@example.org', firstName: 'Bob', lastName: 'Smith' })
  render(<Threads label="Comments on the page" threads={[]} adding members={[bob, bob2]} onPost={() => {}} />)
  fireEvent.click(screen.getByRole('combobox', { name: 'Mention' }))
  expect(await screen.findByRole('option', { name: '@Bob Smith (bob@example.com)' })).toBeTruthy()
  expect(screen.getByRole('option', { name: '@Bob Smith (bob@example.org)' })).toBeTruthy()
})

test('a reply posts its text and its mention to its thread, and resolving names the thread', async () => {
  const onPost = vi.fn()
  const onResolve = vi.fn()
  render(<Threads label="Comments on the page" threads={threads} members={[bob]} onPost={onPost} onResolve={onResolve} />)
  fireEvent.change(screen.getByRole('textbox', { name: 'Reply' }), { target: { value: 'Checked' } })
  const mention = screen.getByRole('combobox', { name: 'Mention' })
  fireEvent.click(mention)
  const bobOption = await screen.findByRole('option', { name: '@b0b00000' })
  fireEvent.pointerDown(bobOption)
  fireEvent.click(bobOption)
  fireEvent.click(screen.getByRole('button', { name: 'Reply' }))
  await vi.waitFor(() => expect(onPost).toHaveBeenCalledWith({ threadId: 't1', text: 'Checked', mentions: [bob] }))
  await vi.waitFor(() => expect(mention.textContent).toBe('@ Mention'))
  fireEvent.click(screen.getByRole('button', { name: 'Resolve' }))
  // Once the thread has closed
  await vi.waitFor(() => expect(onResolve).toHaveBeenCalledWith('t1'))
})

test('a new comment opens a thread and closes its composer once saved, and keeps it when the save fails', async () => {
  const onPost = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const onDone = vi.fn()
  render(<Threads label="Comments on the page" threads={[]} adding onDone={onDone} onPost={onPost} />)
  fireEvent.change(screen.getByRole('textbox', { name: 'Comment' }), { target: { value: 'First' } })
  fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
  await vi.waitFor(() => expect(onPost).toHaveBeenCalledWith({ text: 'First', mentions: [] }))
  expect(onDone).not.toHaveBeenCalled()
  expect(screen.getByDisplayValue('First')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
  await vi.waitFor(() => expect(onDone).toHaveBeenCalledOnce())
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(onDone).toHaveBeenCalledTimes(2)
})
