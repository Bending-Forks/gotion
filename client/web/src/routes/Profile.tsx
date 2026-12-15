import { useEffect } from 'react'
import { Form, useActionData, useLoaderData, useNavigation } from 'react-router'
import { ApiError, call, formAction } from '../api/client'
import type { Profile as ProfileBody } from '../api/types'
import { showProfile } from '../profiles'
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

// Account trims the first and last name, and refuses one with a control character or more than 100 characters
export const changeName = formAction(async ({ request }: { request: Request }) => {
  const form = await request.formData()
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
  if (!me) {
    return (
      <main className="settings">
        <h1>Profile</h1>
        <p className="muted">This Gotion keeps no profiles yet: once it is updated, you can give your name here.</p>
      </main>
    )
  }
  return (
    <main className="settings">
      <h1>Profile</h1>
      {problem && <p role="alert">{problem}</p>}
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
    </main>
  )
}
