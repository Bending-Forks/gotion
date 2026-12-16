import { useEffect } from 'react'
import { Form, replace, useActionData, useLoaderData, useNavigation } from 'react-router'
import { LogOut } from 'lucide-react'
import { ApiError, call, formAction } from '../api/client'
import type { Profile as ProfileBody } from '../api/types'
import { forgetProfiles, showProfile } from '../profiles'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'

// The profile of the signed-in user, none from an Account older than the profiles, which answers 404
export async function profile(): Promise<ProfileBody | null> {
  try {
    return await call<ProfileBody>('GET', '/v1/users/me')
  } catch (e) {
    if (e instanceof ApiError && e.problem.status === 404) return null
    throw e
  }
}

export const profileAction = formAction(async ({ request }: { request: Request }) => {
  const form = await request.formData()
  if (form.get('intent') === 'sign-out') {
    try {
      await call('DELETE', '/v1/sessions')
    } catch (e) {
      // The session may have expired while the profile was open.
      if (!(e instanceof ApiError && e.problem.status === 401)) throw e
    }
    forgetProfiles()
    return replace('/sign-in')
  }
  // Account trims the first and last name, and refuses one with a control character or more than 100 characters
  showProfile(await call<ProfileBody>('PUT', '/v1/users/me', { firstName: String(form.get('firstName')), lastName: String(form.get('lastName')) }))
  return null
})

// The email address the user signs in with, and the name the members of their workspaces see
export function Profile() {
  const me = useLoaderData<typeof profile>()
  const problem = useActionData<string>()
  const busy = useNavigation().state !== 'idle'
  useEffect(() => {
    if (me) showProfile(me)
  }, [me])
  return (
    <main className="settings">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1>Profile</h1>
        <Form method="post">
          <Button type="submit" variant="outline" name="intent" value="sign-out" disabled={busy}>
            <LogOut aria-hidden size={16} /> Sign out
          </Button>
        </Form>
      </div>
      {problem && <p role="alert">{problem}</p>}
      {me ? <ProfileDetails me={me} busy={busy} /> : (
        <p className="muted">This Gotion keeps no profiles yet: once it is updated, you can give your name here.</p>
      )}
    </main>
  )
}

function ProfileDetails({ me, busy }: { me: ProfileBody; busy: boolean }) {
  return (
    <>
      <section>
        <h2>Email</h2>
        <p>{me.email}</p>
      </section>
      <section>
        <h2>Name</h2>
        <Form method="post" className="inline-form" key={`${me.firstName} ${me.lastName}`}>
          <Input name="firstName" aria-label="First name" placeholder="First name" defaultValue={me.firstName} maxLength={100} />
          <Input name="lastName" aria-label="Last name" placeholder="Last name" defaultValue={me.lastName} maxLength={100} />
          <Button type="submit" variant="outline" disabled={busy}>
            Save
          </Button>
        </Form>
        <p className="muted">The members of your workspaces see your name, or your email address while you have none.</p>
      </section>
    </>
  )
}
