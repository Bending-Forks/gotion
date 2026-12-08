import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createBrowserRouter, RouterProvider } from 'react-router'
import './style.css'
import { SignIn, signIn } from './routes/SignIn'
import { SignUp, signUp } from './routes/SignUp'
import { Directory, createWorkspace, directory } from './routes/Directory'
import { Workspace, workspace } from './routes/Workspace'
import { Settings, manage, settings } from './routes/Settings'
import { RouteError } from './routes/RouteError'
import { navigation } from './measures'

// The page carries the editor, the bulk of the bundle, so it loads only when a page opens
const page = { lazy: async () => ({ Component: (await import('./routes/Page')).Page }) }

// Loaders and actions call the gateway; the root route shows what any of them throws, and waits for the first one
const router = createBrowserRouter([
  {
    ErrorBoundary: RouteError,
    HydrateFallback: () => <p>Loading…</p>,
    children: [
      { path: '/sign-in', Component: SignIn, action: signIn },
      { path: '/sign-up', Component: SignUp, action: signUp },
      { path: '/', Component: Directory, loader: directory, action: createWorkspace },
      {
        id: 'workspace',
        path: '/workspaces/:workspaceId',
        Component: Workspace,
        loader: workspace,
        children: [
          { index: true, ...page },
          { path: 'pages/:pageId', ...page },
          { path: 'settings', Component: Settings, loader: settings, action: manage },
        ],
      },
    ],
  },
])

// The page of a route times the opening from when the user started to go there, before its loaders and its code came
// A route with no loader to run and its code already there changes the location at once, with no navigation in between
let idle = true
let location = router.state.location
router.subscribe((state) => {
  if (idle && (state.navigation.state !== 'idle' || state.location !== location)) {
    navigation.startedAt = performance.now()
  }
  idle = state.navigation.state === 'idle'
  location = state.location
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
)
