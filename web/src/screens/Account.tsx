import { useState } from 'react'
import { api, ApiError } from '../api'

const field = { background: 'var(--felt)', color: 'var(--ivory)', border: '1px solid var(--chalk)', borderRadius: 8, padding: '.6rem .8rem', font: 'inherit' } as const

export function Account({ onDeleted }: { onDeleted: () => void }) {
  const [pw, setPw] = useState('')
  const [msg, setMsg] = useState('')
  const [confirming, setConfirming] = useState(false)

  async function download() {
    const data = await api.exportData()
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
    const a = document.createElement('a'); a.href = url; a.download = 'felt-and-dice-data.json'; a.click(); URL.revokeObjectURL(url)
    setMsg('Your data file has been downloaded.')
  }
  async function remove() {
    try { await api.deleteAccount(pw); onDeleted() } catch (e) { setMsg(e instanceof ApiError ? e.message : 'Could not delete the account.') }
  }
  return (
    <div style={{ display: 'grid', gap: '2rem', maxWidth: 560 }}>
      <h1 style={{ fontSize: 'clamp(2rem,5vw,3.2rem)' }}>Your account</h1>
      <section aria-labelledby="exp"><h2 id="exp" style={{ fontSize: '1.4rem' }}>Download your data</h2>
        <p style={{ color: 'var(--ivory-dim)', margin: '.5rem 0 1rem' }}>Profile, settings, play time and every chip movement, as a JSON file.</p>
        <button className="btn" onClick={download}>Download my data</button></section>
      <section aria-labelledby="del"><h2 id="del" style={{ fontSize: '1.4rem' }}>Delete your account</h2>
        <p style={{ color: 'var(--ivory-dim)', margin: '.5rem 0 1rem' }}>This removes your personal data for good. Your chips can’t be recovered.</p>
        {!confirming ? <button className="btn ghost" onClick={() => setConfirming(true)}>Delete my account…</button> : (
          <div style={{ display: 'grid', gap: '.8rem' }}>
            <label>Enter your password to confirm<input type="password" value={pw} onChange={e => setPw(e.target.value)} autoComplete="current-password" style={{ ...field, width: '100%' }} /></label>
            <div style={{ display: 'flex', gap: '.6rem' }}>
              <button className="btn" onClick={remove} disabled={!pw}>Delete permanently</button>
              <button className="btn ghost" onClick={() => { setConfirming(false); setPw('') }}>Cancel</button></div>
          </div>)}
      </section>
      {msg && <p role="status" style={{ color: 'var(--brass)' }}>{msg}</p>}
    </div>
  )
}
