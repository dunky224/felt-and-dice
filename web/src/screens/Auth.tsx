import { useState, type FormEvent } from 'react'
import { api, ApiError, type Me } from '../api'

const field = { background: 'var(--felt)', color: 'var(--text)', border: '1px solid var(--line)', borderRadius: 8, padding: '.65rem .8rem', font: 'inherit', width: '100%' } as const
type Mode = 'login' | 'signup' | 'forgot' | 'reset'

export function Auth({ onAuthed }: { onAuthed: (me: Me) => void }) {
  const token = new URLSearchParams(location.search).get('token')
  const [mode, setMode] = useState<Mode>(location.pathname === '/reset' && token ? 'reset' : 'login')
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    const v = (k: string) => String(f.get(k) ?? '')
    setError(''); setInfo(''); setBusy(true)
    try {
      if (mode === 'login') onAuthed(await api.logIn(v('email'), v('password')))
      else if (mode === 'signup') {
        if (!f.get('adult')) throw new ApiError(400, 'adult', 'Please confirm you are 18 or over.')
        onAuthed(await api.signUp({ email: v('email'), password: v('password'), displayName: v('displayName'), dateOfBirth: v('dob') }))
      } else if (mode === 'forgot') { await api.resetRequest(v('email')); setInfo('If that email has an account, a reset link is on its way.') }
      else { await api.resetConfirm(token!, v('password')); history.replaceState(null, '', '/'); setMode('login'); setInfo('Password changed. Log in with your new password.') }
    } catch (err) { setError(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.') }
    finally { setBusy(false) }
  }

  const title = { login: 'Welcome back.', signup: 'Pull up a chair.', forgot: 'Reset your password.', reset: 'Choose a new password.' }[mode]
  return (
    <main style={{ maxWidth: 440, margin: '4rem auto', padding: '1.75rem', background: 'var(--panel)', border: '1px solid var(--line)', borderRadius: 14, boxShadow: '0 12px 32px rgba(0,0,0,.35)', width: 'calc(100% - 2rem)' }}>
      <p className="brand" style={{ marginBottom: '1rem' }}>Felt &amp; Dice</p>
      <h1>{title}</h1>
      <p className="hint" style={{ margin: '.6rem 0 1.25rem' }}>
        Felt &amp; Dice is a play-money game for adults aged 18 and over. Chips have no cash value and can’t be bought, sold or cashed out.
      </p>
      <form onSubmit={submit} style={{ display: 'grid', gap: '1rem' }} aria-label={title}>
        {mode === 'signup' && <label>Display name<input name="displayName" required minLength={2} maxLength={30} autoComplete="nickname" style={field} /></label>}
        {mode !== 'reset' && <label>Email<input name="email" type="email" required autoComplete="email" style={field} /></label>}
        {mode === 'signup' && <label>Date of birth<input name="dob" type="date" required autoComplete="bday" style={field} /></label>}
        {mode !== 'forgot' && <label>{mode === 'login' ? 'Password' : 'Password (10 characters or more)'}
          <input name="password" type="password" required minLength={mode === 'login' ? 1 : 10} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} style={field} /></label>}
        {mode === 'signup' && <label style={{ display: 'flex', gap: '.6rem', alignItems: 'start' }}>
          <input name="adult" type="checkbox" style={{ marginTop: '.35rem' }} /><span>I am 18 or over and understand chips are play money with no cash value.</span></label>}
        {error && <p role="alert" style={{ color: 'var(--poppy)' }}>{error}</p>}
        {info && <p role="status" style={{ color: 'var(--brass)' }}>{info}</p>}
        <button className="btn block" disabled={busy}>{{ login: 'Log in', signup: 'Create account', forgot: 'Send reset link', reset: 'Save new password' }[mode]}</button>
      </form>
      <nav style={{ display: 'flex', gap: '1.2rem', marginTop: '1.5rem', flexWrap: 'wrap' }}>
        {mode !== 'login' && <button className="btn ghost" onClick={() => { setError(''); setInfo(''); setMode('login') }}>Log in</button>}
        {mode !== 'signup' && <button className="btn ghost" onClick={() => { setError(''); setInfo(''); setMode('signup') }}>Create an account</button>}
        {mode === 'login' && <button className="btn ghost" onClick={() => { setError(''); setInfo(''); setMode('forgot') }}>Forgot password</button>}
      </nav>
    </main>
  )
}
