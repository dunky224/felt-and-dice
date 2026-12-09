import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, type CrashView } from '../api'
import { fmt } from '../types'

// The server draws the crash point, holds it secret, and settles every round. This screen animates the
// multiplier from the server's start time and growth rate, and shows the server's result.
type Pt = { t: number; m: number }
const multAt = (g: number, ms: number) => Math.floor(100 * Math.exp(g * Math.max(ms, 0))) / 100
const reducedMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

export function Crash({ balance, setBalance }: { balance: number; setBalance: (n: number) => void }) {
  const [round, setRound] = useState<CrashView | null>(null)
  const [bet, setBet] = useState('50')
  const [auto, setAuto] = useState('')
  const [mult, setMult] = useState(1)
  const [pts, setPts] = useState<Pt[]>([{ t: 0, m: 1 }])
  const [history, setHistory] = useState<number[]>([])
  const [status, setStatus] = useState('Set a bet and start a round when you are ready.')
  const [busy, setBusy] = useState(false)
  const live = useRef({ raf: 0, skew: 0, lastPaint: 0, cashing: false, lastPoll: 0 })

  const betNum = Number(bet)
  const running = round?.status === 'live'
  const betOk = Number.isInteger(betNum) && betNum >= 1 && betNum <= balance
  const autoNum = auto === '' ? null : Number(auto)
  const autoOk = autoNum === null || (Number.isFinite(autoNum) && autoNum >= 1.01)

  const show = useCallback((r: CrashView) => {
    setRound(r); setBalance(r.balance)
    if (r.status === 'cashed_out') { setMult(r.cashedOutAt! / 100); setStatus(`Cashed out at ${(r.cashedOutAt! / 100).toFixed(2)}×. Returned ${fmt(r.payout ?? 0)} chips.`) }
    if (r.status === 'crashed') { setMult(r.crashPoint! / 100); setStatus(`Round ended at ${(r.crashPoint! / 100).toFixed(2)}×. Stake of ${fmt(r.stake)} chips was not cashed out.`) }
    if (r.status !== 'live' && r.crashPoint !== null) setHistory(h => [r.crashPoint! / 100, ...h].slice(0, 10))
  }, [setBalance])

  const cashOut = useCallback(async () => {
    const l = live.current
    if (l.cashing) return
    l.cashing = true
    try { show(await api.crashCashOut()) }
    catch (e) { setStatus(e instanceof ApiError ? e.message : 'Cash-out failed.'); const s = await api.crashState().catch(() => null); if (s) show(s) }
    finally { l.cashing = false }
  }, [show])

  // Resume a round that was running when the page was loaded.
  useEffect(() => { api.crashState().then(r => { if (r && r.status === 'live') { setRound(r); setStatus('Round in progress.') } }).catch(() => undefined) }, [])

  useEffect(() => {
    if (!round || round.status !== 'live') return
    const l = live.current
    l.skew = round.serverNowMs - Date.now()
    const tick = () => {
      const ms = Date.now() + l.skew - round.startedAtMs
      const m = multAt(round.growthPerMs, ms)
      if (autoNum !== null && autoOk && m >= autoNum && !l.cashing) void cashOut()
      const now = performance.now()
      if (!reducedMotion() || now - l.lastPaint > 500) {
        l.lastPaint = now
        setMult(m)
        setPts(p => [...p, { t: ms / 1000, m }].slice(-400))
      }
      // Ask the server whether the round has crashed (it settles stale rounds on read).
      if (now - l.lastPoll > 400) {
        l.lastPoll = now
        api.crashState().then(r => { if (r && r.status !== 'live') { cancelAnimationFrame(l.raf); show(r) } }).catch(() => undefined)
      }
      l.raf = requestAnimationFrame(tick)
    }
    l.raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(l.raf)
  }, [round, autoNum, autoOk, cashOut, show])

  const start = async () => {
    if (!betOk || !autoOk || running || busy) return
    setBusy(true)
    try {
      const r = await api.crashStart(betNum)
      setPts([{ t: 0, m: 1 }]); setMult(1); setBalance(r.balance); setRound(r)
      setStatus(`Round started with ${fmt(betNum)} chips.`)
    } catch (e) { setStatus(e instanceof ApiError ? e.message : 'Could not start the round.') }
    finally { setBusy(false) }
  }

  const W = 600, H = 300, P = 8
  const tMax = Math.max(8, pts[pts.length - 1]!.t * 1.1)
  const mMax = Math.max(2, pts[pts.length - 1]!.m * 1.15)
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${(P + (p.t / tMax) * (W - 2 * P)).toFixed(1)},${(H - P - ((p.m - 1) / (mMax - 1)) * (H - 2 * P)).toFixed(1)}`).join(' ')
  const input = { background: 'var(--felt)', color: 'var(--ivory)', border: '1px solid var(--chalk)', borderRadius: 8, padding: '.6rem .8rem', width: '100%', font: 'inherit' } as const

  return (
    <div>
      <h1 style={{ fontSize: 'clamp(2rem,5vw,3.2rem)' }}>Crash</h1>
      <p style={{ color: 'var(--ivory-dim)', margin: '.6rem 0 1.5rem', maxWidth: '56ch' }}>
        The multiplier climbs until it stops at a random point. Cash out before then to collect your stake times the multiplier. A cash-out pays the multiplier at the moment the server receives it.
      </p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,300px),1fr))', gap: '1.5rem', alignItems: 'start' }}>
        <section className="table" style={{ padding: 'clamp(1rem,3vw,2rem)', gridColumn: 'span 2', minWidth: 0 }} aria-label="Round">
          <div style={{ fontFamily: 'var(--serif)', fontSize: 'clamp(3rem,12vw,6rem)', lineHeight: 1, color: round && !running ? 'var(--ivory-dim)' : 'var(--ivory)' }}>
            <span aria-hidden="true">{mult.toFixed(2)}×</span>
            <span className="sr">Multiplier {mult.toFixed(2)}</span>
          </div>
          <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Line chart of the multiplier, currently ${mult.toFixed(2)} times`} style={{ width: '100%', height: 'auto', marginTop: '1rem', background: 'rgba(13,34,48,.35)', borderRadius: 12 }}>
            {[0.25, 0.5, 0.75].map(f => <line key={f} x1={P} x2={W - P} y1={H * f} y2={H * f} stroke="var(--chalk)" strokeOpacity=".18" strokeDasharray="3 5" />)}
            <line x1={P} x2={W - P} y1={H - P} y2={H - P} stroke="var(--chalk)" strokeOpacity=".4" />
            <path d={path} fill="none" stroke="var(--brass)" strokeWidth="3" strokeLinejoin="round" strokeLinecap="round" />
          </svg>
          <p role="status" aria-live="polite" style={{ marginTop: '1rem', minHeight: '1.5em' }}>{status}</p>
        </section>

        <form onSubmit={e => { e.preventDefault(); void start() }} style={{ display: 'grid', gap: '1rem' }}>
          <label>Bet (chips)
            <input type="number" inputMode="numeric" min={1} max={balance} step={1} value={bet} disabled={running} onChange={e => setBet(e.target.value)} style={input} aria-invalid={!betOk} />
          </label>
          {!betOk && !running && <p style={{ color: 'var(--ivory-dim)', fontSize: '.9rem' }}>Enter a whole number from 1 to {fmt(balance)}.</p>}
          <label>Auto cash-out at (optional)
            <input type="number" inputMode="decimal" min={1.01} step={0.01} placeholder="e.g. 2.00" value={auto} disabled={running} onChange={e => setAuto(e.target.value)} style={input} aria-invalid={!autoOk} />
          </label>
          {!autoOk && <p style={{ color: 'var(--ivory-dim)', fontSize: '.9rem' }}>Target must be 1.01 or higher, or left empty.</p>}
          <div style={{ display: 'flex', gap: '.8rem', flexWrap: 'wrap' }}>
            <button type="submit" className="btn" disabled={running || busy || !betOk || !autoOk}>Start round</button>
            <button type="button" className="btn ghost" disabled={!running || mult < 1.01} onClick={() => void cashOut()}>Cash out</button>
          </div>
          <p style={{ color: 'var(--ivory-dim)', fontSize: '.9rem' }}>Return to player 99.0%. Chips are play money and have no cash value.</p>
        </form>
      </div>

      <section style={{ marginTop: '2rem' }} aria-labelledby="crash-hist">
        <h2 id="crash-hist" style={{ fontSize: '1.3rem' }}>Last 10 rounds</h2>
        {history.length === 0 ? <p style={{ color: 'var(--ivory-dim)', marginTop: '.5rem' }}>No rounds yet.</p> : (
          <ol style={{ listStyle: 'none', padding: 0, display: 'flex', gap: '.5rem', flexWrap: 'wrap', marginTop: '.6rem' }}>
            {history.map((h, i) => <li key={i} style={{ border: '1px solid rgba(243,236,220,.25)', borderRadius: 'var(--r-pill)', padding: '.2rem .8rem', color: 'var(--ivory)' }}>{h.toFixed(2)}×</li>)}
          </ol>
        )}
      </section>
    </div>
  )
}
