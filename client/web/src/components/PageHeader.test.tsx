// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { PageHeader } from './PageHeader'

afterEach(cleanup)

// jsdom has no Popover API, which every browser Gotion targets has
HTMLElement.prototype.hidePopover ??= () => {}

test('without onChange, as for a Viewer, the metadata can be read but not changed (US-04)', () => {
  render(<PageHeader page={{ title: 'Lab notebook', icon: 'FlaskConical', cover: 'https://images.test/cover.png' }} />)
  expect((screen.getByRole('textbox', { name: 'Title' }) as HTMLInputElement).readOnly).toBe(true)
  expect(screen.queryByRole('button')).toBeNull()
  expect(document.querySelector('img.cover')?.getAttribute('src')).toBe('https://images.test/cover.png')
})

test('an Editor sets the title, the icon and the cover of a page (US-05)', () => {
  const onChange = vi.fn()
  render(<PageHeader page={{ title: 'Experiments' }} onChange={onChange} />)
  fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), { target: { value: 'Lab notebook' } })
  fireEvent.click(screen.getByRole('button', { name: 'FlaskConical', hidden: true }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Link to the cover image', hidden: true }), { target: { value: 'https://images.test/cover.png' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save', hidden: true }))
  fireEvent.load(document.querySelector('form img')!)
  expect(onChange.mock.calls).toEqual([
    [{ title: 'Lab notebook' }],
    [{ title: 'Experiments', icon: 'FlaskConical' }],
    [{ title: 'Experiments', cover: 'https://images.test/cover.png' }],
  ])
})

test('an Editor removes the icon and the cover', () => {
  const onChange = vi.fn()
  render(<PageHeader page={{ title: 'Experiments', icon: 'Star', cover: 'https://images.test/cover.png' }} onChange={onChange} />)
  for (const button of screen.getAllByRole('button', { name: 'Remove', hidden: true })) fireEvent.click(button)
  expect(onChange.mock.calls).toEqual([
    [{ title: 'Experiments', icon: undefined, cover: 'https://images.test/cover.png' }],
    [{ title: 'Experiments', icon: 'Star', cover: undefined }],
  ])
})

test('an icon outside the set of the client stays when the title changes, and the cover input follows the cover prop', () => {
  const onChange = vi.fn()
  const { rerender } = render(<PageHeader page={{ title: 'Experiments', icon: 'NotAnIconOfTheClient' }} onChange={onChange} />)
  expect(document.querySelector('.page-title > .page-icon')).toBeNull()
  expect(screen.getByRole('button', { name: 'Change icon' })).toBeTruthy()
  fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), { target: { value: 'Lab notebook' } })
  expect(onChange).toHaveBeenCalledWith({ title: 'Lab notebook', icon: 'NotAnIconOfTheClient' })

  const coverInput = () => screen.getByRole('textbox', { name: 'Link to the cover image', hidden: true }) as HTMLInputElement
  expect(coverInput().value).toBe('')
  rerender(<PageHeader page={{ title: 'Experiments', cover: 'https://images.test/cover.png' }} onChange={onChange} />)
  expect(coverInput().value).toBe('https://images.test/cover.png')
  rerender(<PageHeader page={{ title: 'Experiments' }} onChange={onChange} />)
  expect(coverInput().value).toBe('')
})

test('a broken link keeps the previous cover and a corrected URL is encoded before saving', () => {
  const onChange = vi.fn()
  render(<PageHeader page={{ title: 'Notes', cover: 'https://images.test/old.png' }} onChange={onChange} />)
  const input = screen.getByLabelText('Link to the cover image')
  const save = screen.getByRole('button', { name: 'Save', hidden: true })
  fireEvent.change(input, { target: { value: 'https://images.test/gallery' } })
  fireEvent.click(save)
  expect(onChange).not.toHaveBeenCalled()
  fireEvent.error(document.querySelector('form img')!)
  expect(screen.getByText(/direct image link/i)).toBeTruthy()
  expect(document.querySelector('img.cover')?.getAttribute('src')).toBe('https://images.test/old.png')
  fireEvent.change(input, { target: { value: 'https://images.test/caffè latte.png?size=large&v=1' } })
  fireEvent.click(save)
  fireEvent.load(document.querySelector('form img')!)
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ title: 'Notes', cover: 'https://images.test/caff%C3%A8%20latte.png?size=large&v=1' })
})

test('a saved image that no longer loads has a visible fallback', () => {
  render(<PageHeader page={{ title: 'Notes', cover: 'https://images.test/old.png' }} />)
  fireEvent.error(document.querySelector('img.cover')!)
  expect(screen.getByText('Cover unavailable')).toBeTruthy()
  expect(document.querySelector('img.cover')).toBeNull()
})
