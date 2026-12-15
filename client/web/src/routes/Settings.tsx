import type { ReactElement } from 'react'
import { AlertDialog } from '@base-ui/react/alert-dialog'
import { Form, redirect, useActionData, useLoaderData, useSubmit, type Params } from 'react-router'
import { LogOut, Trash, UserPlus } from 'lucide-react'
import { call, formAction } from '../api/client'
import type { Invitation, Member, Role } from '../api/types'
import { User } from '../components/User'
import { useUserNames } from '../profiles'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { Select } from '../components/ui/select'
import { useWorkspace } from './Workspace'

const roles = (['Admin', 'Editor', 'Viewer'] satisfies Role[]).map((role) => ({ value: role, label: role }))

// The members and the pending invitations of the workspace (US-03)
export async function settings({ params }: { params: Params }) {
  const path = `/v1/workspaces/${params.workspaceId}`
  const [{ members }, { invitations }] = await Promise.all([
    call<{ members: Member[] }>('GET', `${path}/members`),
    call<{ invitations: Invitation[] }>('GET', `${path}/invitations`),
  ])
  return { members, invitations }
}

// The commands of the settings, one per form, told apart by their intent; Account and Membership check the role (US-02, US-03)
export const manage = formAction(async ({ params, request }: { params: Params; request: Request }) => {
  const form = await request.formData()
  const field = (name: string) => String(form.get(name))
  const workspace = `/v1/workspaces/${params.workspaceId}`
  switch (field('intent')) {
    case 'rename':
      await call('PATCH', workspace, { name: field('name') })
      return null
    case 'invite':
      await call('POST', `${workspace}/invitations`, { email: field('email'), role: field('role') })
      return null
    case 'role':
      await call('PUT', `${workspace}/members/${field('memberId')}/role`, { role: field('role') })
      return null
    case 'remove':
      await call('DELETE', `${workspace}/members/${field('memberId')}`)
      return null
    // Without the workspace the directory opens another one, or stays empty
    case 'delete':
      await call('DELETE', workspace)
      return redirect('/')
    case 'leave':
      await call('POST', `${workspace}/leave`)
      return redirect('/')
  }
  throw new Error(`${field('intent')} is not a command of the settings`)
})

function Confirm({ children, question, onConfirm }: { children: ReactElement; question: string; onConfirm: () => void }) {
  return (
    <AlertDialog.Root>
      <AlertDialog.Trigger render={children} />
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 z-50 bg-black/40" />
        <AlertDialog.Popup className="fixed top-1/2 left-1/2 z-50 w-[min(28rem,92vw)] -translate-1/2 rounded-xl border bg-popover p-6 text-popover-foreground shadow-lg">
          <AlertDialog.Title className="text-lg font-semibold wrap-anywhere">{question}</AlertDialog.Title>
          <div className="mt-6 flex justify-end gap-2">
            <AlertDialog.Close render={<Button variant="outline" />}>Cancel</AlertDialog.Close>
            <AlertDialog.Close render={<Button variant="destructive" />} onClick={onConfirm}>Confirm</AlertDialog.Close>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  )
}

export function Settings() {
  const { members, invitations } = useLoaderData<typeof settings>()
  const userName = useUserNames(members.map((m) => m.userId))
  const problem = useActionData<string>()
  const { current } = useWorkspace()
  const admin = current.role === 'Admin'
  const submit = useSubmit()
  return (
    <main className="settings">
      <h1>Settings and members</h1>
      {problem && <p role="alert">{problem}</p>}

      <section>
        <h2>Workspace</h2>
        {admin ? (
          <Form method="post" className="inline-form">
            <Input name="name" aria-label="Workspace name" defaultValue={current.name} required />
            <Button type="submit" variant="outline" name="intent" value="rename">
              Rename
            </Button>
          </Form>
        ) : (
          <p>{current.name}</p>
        )}
      </section>

      <section>
        <h2>Members <span className="muted">{members.length}</span></h2>
        <ul className="rows">
          {members.map((m) => (
            <li key={m.userId}>
              <User userId={m.userId} withEmail />
              {admin ? (
                <>
                  <Select
                    aria-label="Role"
                    options={roles}
                    value={m.role}
                    onValueChange={(role) => submit({ intent: 'role', memberId: m.userId, role }, { method: 'post' })}
                  />
                  <Confirm
                    question={`Remove ${userName(m.userId)} from this workspace?`}
                    onConfirm={() => submit({ intent: 'remove', memberId: m.userId }, { method: 'post' })}
                  >
                    <Button variant="ghost" className="remove-member">Remove</Button>
                  </Confirm>
                </>
              ) : (
                <span className="muted">{m.role}</span>
              )}
            </li>
          ))}
        </ul>
        <Confirm question="Leave this workspace?" onConfirm={() => submit({ intent: 'leave' }, { method: 'post' })}>
          <Button variant="ghost" value="leave" className="justify-self-start">
            <LogOut aria-hidden size={16} /> Leave workspace
          </Button>
        </Confirm>
      </section>

      <section>
        <h2>Invitations</h2>
        {admin && (
          <Form method="post" className="inline-form">
            <Input name="email" type="email" aria-label="Email of the invitee" placeholder="Email" required />
            <Select name="role" aria-label="Role of the invitee" defaultValue="Editor" options={roles} />
            <Button type="submit" name="intent" value="invite">
              <UserPlus aria-hidden size={16} /> Invite
            </Button>
          </Form>
        )}
        {invitations.length === 0 ? (
          <p className="muted">No pending invitations</p>
        ) : (
          <ul className="rows">
            {invitations.map((i) => (
              <li key={i.inviteeId}>
                <User userId={i.inviteeId} withEmail /> <span className="muted">{i.role}, pending</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {admin && (
        <section>
          <h2>Delete workspace</h2>
          <p className="muted">Deleting this workspace permanently removes its pages and discussions.</p>
          <Confirm
            question={`Delete ${current.name} with all its pages and discussions?`}
            onConfirm={() => submit({ intent: 'delete' }, { method: 'post' })}
          >
            <Button variant="destructive" className="danger justify-self-start">
              <Trash aria-hidden size={16} /> Delete workspace
            </Button>
          </Confirm>
        </section>
      )}
    </main>
  )
}
