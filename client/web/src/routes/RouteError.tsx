import { Link, useRouteError } from 'react-router'

// What a loader or an action threw, other than a redirect: the problem of the gateway or a network error
export function RouteError() {
  const error = useRouteError()
  return (
    <main className="directory">
      <h1>Unable to open Gotion</h1>
      <p role="alert">{error instanceof Error ? error.message : 'Something went wrong'}</p>
      <Link to="/">Back to workspaces</Link>
    </main>
  )
}
