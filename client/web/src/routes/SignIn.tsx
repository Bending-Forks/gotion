import { redirect } from 'react-router'
import { call, formAction } from '../api/client'
import { CredentialsForm, credentials } from '../components/CredentialsForm'
import { forgetProfiles } from '../profiles'

// Goes to the Workspace directory, or stays on the form with the problem
export const signIn = formAction(async ({ request }: { request: Request }) => {
  await call('POST', '/v1/sessions', await credentials(request))
  forgetProfiles()
  return redirect('/')
})

export function SignIn() {
  return <CredentialsForm />
}
