import { Form, Link, useActionData, useNavigation } from 'react-router'
import { useState } from 'react'
import { ArrowRight, Eye, EyeOff } from 'lucide-react'
import type { Credentials, Registration } from '../api/types'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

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
  const [visible, setVisible] = useState(false)
  const busy = useNavigation().state !== 'idle'
  return (
    <main className="auth">
      <div className="wordmark">
        <img src="/gotion.png" alt="" width={40} height={40} /> Gotion
      </div>
      <Card className="[--card-spacing:clamp(20px,5vw,32px)] rounded-2xl shadow-sm text-base">
        <CardHeader>
          <h1 className="text-3xl tracking-tight font-semibold">{signUp ? 'Create your account' : 'Welcome back'}</h1>
          <CardDescription>{signUp ? 'Register with your email address.' : 'Sign in to open your workspaces.'}</CardDescription>
        </CardHeader>
        <CardContent>
          <Form method="post" className="grid gap-6">
            {signUp && (
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-2">
                  <Label htmlFor="firstName">First name</Label>
                  <Input className="h-13 md:text-base" id="firstName" name="firstName" autoComplete="given-name" maxLength={100} />
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="lastName">Last name</Label>
                  <Input className="h-13 md:text-base" id="lastName" name="lastName" autoComplete="family-name" maxLength={100} />
                </div>
              </div>
            )}
            <div className="grid gap-2">
              <Label htmlFor="email">Email</Label>
              <Input className="h-13 md:text-base" id="email" name="email" type="email" inputMode="email" placeholder="you@example.com" autoComplete="username" required />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="password">Password</Label>
              <div className="relative">
                <Input className="h-13 pr-13 md:text-base" id="password" name="password" type={visible ? 'text' : 'password'} autoComplete={signUp ? 'new-password' : 'current-password'} required />
                <Button type="button" variant="ghost" size="icon-lg" className="absolute inset-y-0 right-1 my-auto text-muted-foreground" aria-label="Show characters" aria-pressed={visible} aria-controls="password" onClick={() => setVisible(!visible)}>
                  {visible ? <EyeOff size={17} /> : <Eye size={17} />}
                </Button>
              </div>
            </div>
            <span className="sr-only" role="status">{busy && 'Opening your workspace…'}</span>
            {problem && <p role="alert">{problem}</p>}
            <Button type="submit" className="h-13 text-base" disabled={busy}>
              {busy ? 'Opening…' : signUp ? 'Sign up' : 'Sign in'} <ArrowRight aria-hidden />
            </Button>
          </Form>
        </CardContent>
        <CardFooter className="justify-center text-muted-foreground py-2">
          {signUp ? 'Already registered?' : 'No account yet?'}&nbsp;
          <Link to={signUp ? '/sign-in' : '/sign-up'} className="inline-flex min-h-11 items-center text-primary underline-offset-4 hover:underline">
            {signUp ? 'Sign in' : 'Sign up'}
          </Link>
        </CardFooter>
      </Card>
    </main>
  )
}
