import { Link, redirect, useFetcher } from 'react-router'
import { Plus, UserRound } from 'lucide-react'
import { call, formAction } from '../api/client'
import type { Directory as DirectoryBody, Workspace } from '../api/types'
import { Invitations, Notifications } from '../components/Inbox'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

// At login Gotion opens the main workspace or, with none, the first of the directory, which becomes main once open; with no workspace the directory stays (US-02)
export async function directory() {
  const { workspaces } = await call<DirectoryBody>('GET', '/v1/directory')
  const open = workspaces.find((w) => w.main) ?? workspaces[0]
  if (open) throw redirect(`/workspaces/${open.workspaceId}`)
  return null
}

// Membership consumes Workspace Created asynchronously. Wait for the grant before calling Open.
export async function openCreatedWorkspace(signal: AbortSignal, workspaceId?: string) {
  for (let attempt = 0; attempt < 12; attempt++) {
    signal.throwIfAborted()
    const { workspaces } = await call<DirectoryBody>('GET', '/v1/directory')
    const created = workspaceId ? workspaces.find((w) => w.workspaceId === workspaceId) : workspaces[0]
    if (created) return redirect(`/workspaces/${created.workspaceId}`)
    await new Promise((resolve) => setTimeout(resolve, Math.min(100 * 2 ** attempt, 1000)))
  }
  return redirect('/')
}

// The new workspace has the user as its first Admin and one root page (US-02)
export const createWorkspace = formAction(async ({ request }: { request: Request }) => {
  const name = String((await request.formData()).get('name'))
  const { workspaceId } = await call<Workspace>('POST', '/v1/workspaces', { name })
  return openCreatedWorkspace(request.signal, workspaceId)
})

// The empty Workspace directory, from which a user who belongs to no workspace creates one or accepts an invitation (US-01),
// or reaches their profile
export function Directory() {
  return (
    <main className="directory">
      <h1>Welcome to Gotion</h1>
      <p>Accept an invitation or create a workspace to get started.</p>
      <Link to="/profile">
        <UserRound aria-hidden size={16} /> Profile
      </Link>
      <Invitations />
      <CreateWorkspace />
      <Notifications />
    </main>
  )
}

// Posts to the directory from wherever it is shown, and stays there with the problem if the name is refused
export function CreateWorkspace() {
  const fetcher = useFetcher<string>()
  return (
    <fetcher.Form method="post" action="/" className="inline-form">
      <Input name="name" aria-label="Workspace name" placeholder="New workspace" required />
      <Button type="submit" disabled={fetcher.state !== 'idle'}>
        <Plus aria-hidden /> {fetcher.state === 'idle' ? 'Create' : 'Opening…'}
      </Button>
      {fetcher.data && <p role="alert">{fetcher.data}</p>}
    </fetcher.Form>
  )
}
