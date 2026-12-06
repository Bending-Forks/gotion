import { Form, Link, useActionData } from 'react-router'
import { LogIn, UserPlus } from 'lucide-react'
import type { Credentials } from '../api/types'

// The email address and password a sign-in or a registration form sends (US-01)
export async function credentials(request: Request): Promise<Credentials> {
  const form = await request.formData()
  return { email: String(form.get('email')), password: String(form.get('password')) }
}

// The form of Sign in, or of Sign up with signUp, with the problem its action returned
export function CredentialsForm({ signUp = false }: { signUp?: boolean }) {
  const problem = useActionData<string>()
  const Icon = signUp ? UserPlus : LogIn
  return (
    <main className="auth">
      <h1>{signUp ? 'Create your Gotion account' : 'Sign in to Gotion'}</h1>
      <Form method="post">
        <label>
          Email <input name="email" type="email" autoComplete="username" required />
        </label>
        <label>
          Password{' '}
          <input name="password" type="password" autoComplete={signUp ? 'new-password' : 'current-password'} required />
        </label>
        {problem && <p role="alert">{problem}</p>}
        <button type="submit" className="primary">
          <Icon aria-hidden size={16} /> {signUp ? 'Sign up' : 'Sign in'}
        </button>
      </Form>
      <p>
        {signUp ? 'Already registered? ' : 'No account yet? '}
        <Link to={signUp ? '/sign-in' : '/sign-up'}>{signUp ? 'Sign in' : 'Sign up'}</Link>
      </p>
    </main>
  )
}
