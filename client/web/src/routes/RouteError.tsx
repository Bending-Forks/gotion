import { useEffect } from 'react'
import { Link, useRouteError } from 'react-router'
import { ApiError } from '../api/client'

// What a loader or an action threw, other than a redirect: the problem of the gateway or a network error
export function RouteError() {
  const error = useRouteError()
  // A failure, unlike a refusal of the gateway, goes to the window as an uncaught error would, where the Sentry SDK of
  // development listens: this boundary catches it first
  useEffect(() => {
    if (error instanceof Error && !(error instanceof ApiError && error.problem.status < 500)) reportError(error)
  }, [error])
  return (
    <main className="directory">
      <h1>Unable to open Gotion</h1>
      <p role="alert">{error instanceof Error ? error.message : 'Something went wrong'}</p>
      <Link to="/">Back to workspaces</Link>
    </main>
  )
}
