import { openCreatedWorkspace } from './Directory'
import { call, formAction } from '../api/client'
import { CredentialsForm, registration } from '../components/CredentialsForm'
import { forgetProfiles } from '../profiles'

// Registers the user, with the first and last name they gave, who gets a first workspace as its Admin, then signs them in (US-01)
export const signUp = formAction(async ({ request }: { request: Request }) => {
  const user = await registration(request)
  await call('POST', '/v1/users', user)
  await call('POST', '/v1/sessions', { email: user.email, password: user.password })
  forgetProfiles()
  return openCreatedWorkspace(request.signal)
})

export function SignUp() {
  return <CredentialsForm signUp />
}
