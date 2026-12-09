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
  const area = `${path} L${(P + (pts[pts.length - 1]!.t / tMax) * (W - 2 * P)).toFixed(1)},${H - P} L${P},${H - P} Z`

  return (
    <div>
      <h1>Crash</h1>
      <p className="hint" style={{ marginBottom: '1rem' }}>
        The multiplier climbs until it stops at a random point. Cash out before then to collect your stake times the multiplier. A cash-out pays the multiplier at the moment the server receives it.
      </p>
      <div className="gamebox">
        <form className="controls" onSubmit={e => { e.preventDefault(); void start() }}>
          <label className="field">Bet (chips)
            <input type="number" inputMode="numeric" min={1} max={balance} step={1} value={bet} disabled={running} onChange={e => setBet(e.target.value)} aria-invalid={!betOk} />
          </label>
          {!betOk && !running && <p className="hint">Enter a whole number from 1 to {fmt(balance)}.</p>}
          <label className="field">Auto cash-out at (optional)
            <input type="number" inputMode="decimal" min={1.01} step={0.01} placeholder="e.g. 2.00" value={auto} disabled={running} onChange={e => setAuto(e.target.value)} aria-invalid={!autoOk} />
          </label>
          {!autoOk && <p className="hint">Target must be 1.01 or higher, or left empty.</p>}
          <button type="submit" className="btn block" disabled={running || busy || !betOk || !autoOk}>Start round</button>
          <button type="button" className="btn ghost block" disabled={!running || mult < 1.01} onClick={() => void cashOut()}>Cash out</button>
          <p className="hint">Return to player 99.0%. Chips are play money and have no cash value.</p>
        </form>

        <section className="stage" aria-label="Round">
          <div style={{ fontFamily: 'var(--sans, inherit)', fontWeight: 800, fontVariantNumeric: 'tabular-nums', fontSize: 'clamp(3rem,10vw,5.5rem)', lineHeight: 1, letterSpacing: '-.02em', color: running ? 'var(--brass)' : 'var(--muted)' }}>
            <span aria-hidden="true">{mult.toFixed(2)}×</span>
            <span className="sr">Multiplier {mult.toFixed(2)}</span>
          </div>
          <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Line chart of the multiplier, currently ${mult.toFixed(2)} times`} style={{ width: '100%', height: 'auto', background: 'rgba(9,18,26,.45)', borderRadius: 10 }}>
            {[0.25, 0.5, 0.75].map(f => <line key={f} x1={P} x2={W - P} y1={H * f} y2={H * f} stroke="#fff" strokeOpacity=".06" />)}
            <line x1={P} x2={W - P} y1={H - P} y2={H - P} stroke="#fff" strokeOpacity=".15" />
            <path d={area} fill="var(--brass)" fillOpacity=".12" stroke="none" />
            <path d={path} fill="none" stroke="var(--brass)" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
          </svg>
          <p role="status" aria-live="polite" style={{ minHeight: '1.5em' }}>{status}</p>
        </section>
      </div>

      <section style={{ marginTop: '1.5rem' }} aria-labelledby="crash-hist">
        <h2 id="crash-hist" style={{ fontSize: '1rem' }}>Last 10 rounds</h2>
        {history.length === 0 ? <p className="hint" style={{ marginTop: '.5rem' }}>No rounds yet.</p> : (
          <ol style={{ listStyle: 'none', padding: 0, display: 'flex', gap: '.5rem', flexWrap: 'wrap', marginTop: '.6rem' }}>
            {history.map((h, i) => <li key={i} className="pill">{h.toFixed(2)}×</li>)}
          </ol>
        )}
      </section>
    </div>
  )
}
