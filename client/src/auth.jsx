import { useEffect, useState } from 'react'
import { ArrowRight, Eye, EyeOff, LifeBuoy } from 'lucide-react'
import {
  emailMaxLength, nameMaxLength, passwordHelp, passwordMaxLength, passwordMinLength, registrationInput,
} from '../../shared/registration.js'
import { api } from './api.js'
import { ErrorMessage } from './tickets.jsx'
import { ThemeButton } from './workspace-tools.jsx'

export function Brand() {
  return <div className="brand"><span className="brand-mark"><LifeBuoy size={24} /></span><div><strong>Incident-IQ</strong><small>Support desk</small></div></div>
}

function PasswordField({ label, autoComplete, name = 'password', minLength, description }) {
  const [visible, setVisible] = useState(false)
  return <div className="password-field">
    <label htmlFor={name}>{label}</label>
    <div className="password-input">
      <input id={name} name={name} type={visible ? 'text' : 'password'} autoComplete={autoComplete}
        minLength={minLength} maxLength={passwordMaxLength} aria-describedby={description} required />
      <button type="button" className="icon-button" aria-label={`${visible ? 'Hide' : 'Show'} ${label.toLowerCase()}`}
        aria-controls={name} onClick={() => setVisible(!visible)}>
        {visible ? <EyeOff size={17} /> : <Eye size={17} />}
      </button>
    </div>
  </div>
}

export function SignIn({ onSignIn, registrationComplete }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function signIn(event) {
    event.preventDefault()
    setBusy(true)
    setError('')
    const body = Object.fromEntries(new FormData(event.currentTarget))
    try {
      onSignIn(await api('/auth/login', { method: 'POST', body }))
    } catch (error) {
      setError(error.message)
    } finally {
      setBusy(false)
    }
  }

  return <main className="signin-shell">
    <section className="signin" aria-labelledby="signin-title">
      <div className="auth-heading"><Brand /><ThemeButton /></div>
      <h1 id="signin-title">Sign in</h1>
      <p className="muted">Access your support tickets and conversations.</p>
      {registrationComplete && <p className="auth-success" role="status">Account created. Sign in to continue.</p>}
      <form onSubmit={signIn} aria-busy={busy}>
        <ErrorMessage>{error}</ErrorMessage>
        <label>Email address<input name="email" type="email" autoComplete="username" maxLength={emailMaxLength} placeholder="you@example.com" required /></label>
        <PasswordField label="Password" autoComplete="current-password" />
        <button className="primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'} <ArrowRight size={17} /></button>
      </form>
      <p className="auth-footer">New to Incident-IQ? <a href="/signup">Create an account</a></p>
    </section>
  </main>
}

const roleLabels = { requester: 'Requester', agent: 'Support Agent' }
const registrationUnavailable = 'Registration is temporarily unavailable.'

function registrationError(error) {
  return error.status === 401 ? registrationUnavailable : error.message
}

export function SignUp({ onRegistered }) {
  const [roles, setRoles] = useState(null)
  const [roleError, setRoleError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    api('/auth/registration', { signal: controller.signal }).then((result) => {
      const availableRoles = result?.roles
      if (!Array.isArray(availableRoles) || !availableRoles.length
        || !availableRoles.every((role) => Object.hasOwn(roleLabels, role))) {
        throw new Error(registrationUnavailable)
      }
      if (!controller.signal.aborted) setRoles(availableRoles)
    }).catch((error) => {
      if (!controller.signal.aborted) setRoleError(registrationError(error))
    })
    return () => controller.abort()
  }, [attempt])

  async function register(event) {
    event.preventDefault()
    const form = event.currentTarget
    const result = registrationInput.safeParse(Object.fromEntries(new FormData(form)))
    if (!result.success) {
      const [issue] = result.error.issues
      setError(issue.message)
      form.elements.namedItem(issue.path[0])?.focus()
      return
    }

    setError('')
    setBusy(true)
    try {
      await api('/auth/register', { method: 'POST', body: result.data })
      onRegistered()
    } catch (error) {
      setError(registrationError(error))
    } finally {
      setBusy(false)
    }
  }

  return <main className="signin-shell">
    <section className="signin signup" aria-labelledby="signup-title">
      <div className="auth-heading"><Brand /><ThemeButton /></div>
      <h1 id="signup-title">Create your account</h1>
      <p className="muted">Join the Incident-IQ support desk.</p>
      <form onSubmit={register} aria-busy={busy}>
        <ErrorMessage>{error || roleError}</ErrorMessage>
        <div className="signup-names">
          <label>First name<input name="firstName" autoComplete="given-name" maxLength={nameMaxLength} required /></label>
          <label>Last name<input name="lastName" autoComplete="family-name" maxLength={nameMaxLength} required /></label>
        </div>
        <label>Email address<input name="email" type="email" autoComplete="email" maxLength={emailMaxLength} placeholder="you@example.com" required /></label>
        <label>Role
          <select name="role" disabled={!roles} required>
            {roles ? roles.map((role) => <option value={role} key={role}>{roleLabels[role]}</option>)
              : <option value="">{roleError ? 'Roles unavailable' : 'Loading roles…'}</option>}
          </select>
        </label>
        {roleError && <button type="button" className="secondary" onClick={() => { setRoleError(''); setAttempt(attempt + 1) }}>Retry loading roles</button>}
        <div>
          <PasswordField label="Password" autoComplete="new-password" minLength={passwordMinLength} description="password-help" />
          <small id="password-help" className="password-help">{passwordHelp}</small>
        </div>
        <PasswordField label="Confirm password" name="confirmPassword" autoComplete="new-password" />
        <button className="primary" disabled={busy || !roles}>{busy ? 'Creating account…' : 'Create account'} <ArrowRight size={17} /></button>
      </form>
      <p className="auth-footer">Already have an account? <a href="/signin">Sign in</a></p>
    </section>
  </main>
}
