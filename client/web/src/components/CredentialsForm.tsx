import { Form, Link, useActionData, useNavigation } from 'react-router'
import { ArrowRight, Layers } from 'lucide-react'
import type { Credentials, Registration } from '../api/types'

// The email address and password a sign-in form sends (US-01)
export async function credentials(request: Request): Promise<Credentials> {
  const { email, password } = await registration(request)
  return { email, password }
}

// What a registration form sends: the credentials, and the first and last name, empty when not given (US-01)
export async function registration(request: Request): Promise<Required<Registration>> {
  const form = await request.formData()
  const field = (name: string) => String(form.get(name) ?? '')
  return { email: field('email'), password: field('password'), firstName: field('firstName'), lastName: field('lastName') }
}

// The form of Sign in, or of Sign up with signUp, with the problem its action returned
export function CredentialsForm({ signUp = false }: { signUp?: boolean }) {
  const problem = useActionData<string>()
  const busy = useNavigation().state !== 'idle'
  return (
    <main className="auth">
      <div className="wordmark">
        <Layers aria-hidden size={24} /> Gotion
      </div>
      <h1>{signUp ? 'Create your account' : 'Welcome back'}</h1>
      <Form method="post">
        {signUp && (
          <div className="name-fields">
            <label>
              First name <input name="firstName" autoComplete="given-name" maxLength={100} />
            </label>
            <label>
              Last name <input name="lastName" autoComplete="family-name" maxLength={100} />
            </label>
          </div>
        )}
        <label>
          Email <input name="email" type="email" placeholder="you@example.com" autoComplete="username" required />
        </label>
        <label>
          Password <input name="password" type="password" autoComplete={signUp ? 'new-password' : 'current-password'} required />
        </label>
        {problem && <p role="alert">{problem}</p>}
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'Opening…' : signUp ? 'Sign up' : 'Sign in'} <ArrowRight aria-hidden size={16} />
        </button>
      </Form>
      <p>
        {signUp ? 'Already registered? ' : 'No account yet? '}
        <Link to={signUp ? '/sign-in' : '/sign-up'}>{signUp ? 'Sign in' : 'Sign up'}</Link>
      </p>
    </main>
  )
}
