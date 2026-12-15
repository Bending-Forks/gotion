// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { createRoutesStub } from 'react-router'
import { afterEach, expect, test } from 'vitest'
import { ApiError } from '../api/client'
import { RouteError } from './RouteError'

afterEach(cleanup)

// The errors the page reports to the window, as an uncaught one would be, where the Sentry SDK of development listens
async function reported(thrown: Error): Promise<unknown[]> {
  const errors: unknown[] = []
  const listener = (e: ErrorEvent) => {
    e.preventDefault()
    errors.push(e.error)
  }
  window.addEventListener('error', listener)
  const Stub = createRoutesStub([
    {
      path: '/',
      ErrorBoundary: RouteError,
      HydrateFallback: () => null,
      loader: () => {
        throw thrown
      },
      Component: () => null,
    },
  ])
  render(<Stub />)
  await screen.findByRole('alert')
  // The alert shows at the commit, and the page reports in an effect after it: React runs the effects on Node in a setImmediate,
  // which a timer of zero can overtake, so the listener waits for one queued after them
  await new Promise((resolve) => setImmediate(resolve))
  window.removeEventListener('error', listener)
  return errors
}

test.each([
  ['a network error', new TypeError('Failed to fetch')],
  ['a failure of the gateway', new ApiError({ title: 'Bad Gateway', status: 502 })],
])('reports %s', async (_, error) => {
  expect(await reported(error)).toEqual([error])
})

test('does not report a refusal, which the page shows as it is', async () => {
  expect(await reported(new ApiError({ title: 'Not Found', status: 404 }))).toEqual([])
})
