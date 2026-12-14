import { openCreatedWorkspace } from './Directory'
import { call, formAction } from '../api/client'
import { CredentialsForm, credentials } from '../components/CredentialsForm'

// Registers the user, who gets a first workspace as its Admin, then signs them in (US-01)
export const signUp = formAction(async ({ request }: { request: Request }) => {
  const registration = await credentials(request)
  await call('POST', '/v1/users', registration)
  await call('POST', '/v1/sessions', registration)
  return openCreatedWorkspace(request.signal)
})

export function SignUp() {
  return <CredentialsForm signUp />
}
