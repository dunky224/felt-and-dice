import { useEffect, useId, useState } from 'react'
import { api, ApiError } from '../api'
import { fmt } from '../types'

type Mode = 'under' | 'over'
interface Roll { id: number; roll: number; mode: Mode; target: number; bet: number; payout: number }
// The server rolls 0.00 to 99.99 and settles every bet; this screen only shows what it returns.

const muted = { color: 'var(--ivory-dim)' } as const

// Under wins on roll < target; over wins on roll >= target, so chances are exactly target% / (100-target)%.
const chanceOf = (mode: Mode, target: number) => (mode === 'under' ? target : 100 - target)

export function Dice({ balance, setBalance }: { balance: number; setBalance: (n: number) => void }) {
  const uid = useId()
  const [target, setTarget] = useState(50)
  const [mode, setMode] = useState<Mode>('under')
  const [betText, setBetText] = useState('10')
  const [history, setHistory] = useState<Roll[]>([])
  const [last, setLast] = useState<Roll | null>(null)
  const [multBps, setMultBps] = useState(19800)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const chance = chanceOf(mode, target)
  const mult = multBps / 10000
  useEffect(() => { let live = true; api.diceQuote(target * 100, mode).then(q => { if (live) setMultBps(q.multiplierBps) }).catch(() => undefined); return () => { live = false } }, [target, mode])
  const bet = Math.floor(Number(betText))
  const betOk = Number.isFinite(bet) && bet >= 1 && bet <= balance
  const payoutIfWin = betOk ? Math.floor((bet * multBps) / 10000) : 0

  const roll = async () => {
    if (!betOk || busy) return
    setBusy(true); setError('')
    try {
      const r = await api.dice(bet, target * 100, mode)
      const entry: Roll = { id: Date.now() + Math.random(), roll: r.roll / 100, mode, target, bet, payout: r.payout }
      setBalance(r.balance)
      setLast(entry)
      setHistory(h => [entry, ...h].slice(0, 15))
    } catch (e) { setError(e instanceof ApiError ? e.message : 'The roll could not be completed.') }
    finally { setBusy(false) }
  }

  const digits = last ? last.roll.toFixed(2).padStart(5, '0').replace('.', '') : null
  const field = { background: 'var(--felt)', color: 'var(--ivory)', border: '1px solid var(--chalk)', borderRadius: 8, padding: '.6rem .8rem', font: 'inherit', width: '100%' } as const

  return (
    <div>
      <h1 style={{ fontSize: 'clamp(2rem,5vw,3.2rem)' }}>Dice</h1>
      <p style={{ ...muted, margin: '.5rem 0 1.5rem', maxWidth: '52ch' }}>
        Pick a target, then roll over or under. The roll is 0.00 to 99.99. Return to player is 99%.
      </p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(300px,1fr))', gap: '1.5rem', alignItems: 'start' }}>
        <section className="table" aria-labelledby={`${uid}-res`} style={{ textAlign: 'center', minHeight: 300, display: 'grid', placeItems: 'center', alignContent: 'center', gap: '1rem' }}>
          <h2 id={`${uid}-res`} className="sr">Result</h2>
          <div aria-live="polite" role="status" style={{ display: 'grid', gap: '1rem', justifyItems: 'center' }}>
            {last && digits ? (
              <>
                <div aria-hidden="true" style={{ display: 'flex', gap: '.5rem' }}>
                  {[...digits].map((d, i) => (
                    <span key={i} className="playcard" style={{ width: 'clamp(48px,12vw,72px)', height: 'clamp(64px,16vw,96px)', fontSize: 'clamp(1.8rem,6vw,2.8rem)' }}>{d}</span>
                  ))}
                </div>
                <p className="sr">Rolled {last.roll.toFixed(2)}</p>
                <p style={{ fontSize: '1.1rem' }}>
                  {last.payout > 0 ? <>Won <strong>{fmt(last.payout)}</strong> chips</> : <>Lost <strong>{fmt(last.bet)}</strong> chips</>}
                </p>
              </>
            ) : (
              <p style={muted}>Set your bet and roll.</p>
            )}
          </div>
        </section>

        <section aria-label="Bet controls" style={{ display: 'grid', gap: '1.2rem' }}>
          <div role="group" aria-label="Roll direction" style={{ display: 'flex', gap: '.5rem' }}>
            {(['under', 'over'] as Mode[]).map(m => (
              <button key={m} type="button" aria-pressed={mode === m} onClick={() => { setMode(m); setTarget(t => Math.min(Math.max(t, m === 'under' ? 1 : 2), m === 'under' ? 98 : 99)) }}
                className={mode === m ? 'btn' : 'btn ghost'} style={{ flex: 1, textTransform: 'capitalize' }}>
                Roll {m}
              </button>
            ))}
          </div>

          <div>
            <label htmlFor={`${uid}-t`} style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '.4rem' }}>
              <span>Target</span><strong style={{ fontFamily: 'var(--serif)', fontSize: '1.4rem' }}>{target}</strong>
            </label>
            <input id={`${uid}-t`} type="range" min={mode === 'under' ? 1 : 2} max={mode === 'under' ? 98 : 99} step={1} value={target}
              onChange={e => setTarget(Number(e.target.value))}
              aria-valuetext={`Roll ${mode} ${target}`}
              style={{ width: '100%', accentColor: 'var(--brass)', minHeight: 32 }} />
            <div aria-hidden="true" style={{ display: 'flex', justifyContent: 'space-between', ...muted, fontSize: '.8rem' }}><span>{mode === 'under' ? 1 : 2}</span><span>{mode === 'under' ? 98 : 99}</span></div>
          </div>

          <dl style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.8rem', margin: 0 }}>
            <div style={{ border: '1px solid rgba(243,236,220,.2)', borderRadius: 10, padding: '.7rem 1rem' }}>
              <dt style={{ ...muted, fontSize: '.85rem' }}>Win chance</dt>
              <dd style={{ margin: 0, fontWeight: 650, fontSize: '1.3rem' }}>{chance.toFixed(2)}%</dd>
            </div>
            <div style={{ border: '1px solid rgba(243,236,220,.2)', borderRadius: 10, padding: '.7rem 1rem' }}>
              <dt style={{ ...muted, fontSize: '.85rem' }}>Payout multiplier</dt>
              <dd style={{ margin: 0, fontWeight: 650, fontSize: '1.3rem', color: 'var(--brass)' }}>{mult.toFixed(4)}x</dd>
            </div>
          </dl>
          <p style={{ ...muted, fontSize: '.9rem' }}>
            Wins when the roll is {mode === 'under' ? 'below' : 'at or above'} {target}.
          </p>

          <div>
            <label htmlFor={`${uid}-b`} style={{ display: 'block', marginBottom: '.4rem' }}>Bet (chips)</label>
            <input id={`${uid}-b`} type="number" inputMode="numeric" min={1} max={balance} step={1} value={betText}
              onChange={e => setBetText(e.target.value)} aria-invalid={!betOk} aria-describedby={`${uid}-bh`} style={field} />
            <p id={`${uid}-bh`} style={{ ...muted, fontSize: '.9rem', marginTop: '.4rem' }}>
              {betOk ? `Pays ${fmt(payoutIfWin)} chips if you win.` : `Enter a whole number from 1 to ${fmt(balance)}.`}
            </p>
          </div>

          {error && <p role="alert" style={{ color: 'var(--poppy)' }}>{error}</p>}
          <button type="button" className="btn" onClick={roll} disabled={!betOk || busy} style={{ fontSize: '1.1rem', padding: '.9rem 1.4rem' }}>Roll</button>
        </section>
      </div>

      <section aria-labelledby={`${uid}-h`} style={{ marginTop: '2rem' }}>
        <h2 id={`${uid}-h`} style={{ fontSize: '1.4rem', marginBottom: '.6rem' }}>Recent rolls</h2>
        {history.length === 0 ? <p style={muted}>No rolls yet.</p> : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 420 }}>
              <thead>
                <tr style={{ ...muted, textAlign: 'left', fontSize: '.85rem' }}>
                  <th scope="col" style={{ padding: '.3rem .5rem' }}>Roll</th>
                  <th scope="col">Bet</th><th scope="col">Condition</th>
                  <th scope="col" style={{ textAlign: 'right', paddingRight: '.5rem' }}>Result</th>
                </tr>
              </thead>
              <tbody>
                {history.map(h => (
                  <tr key={h.id} style={{ borderTop: '1px solid rgba(243,236,220,.12)' }}>
                    <td style={{ padding: '.4rem .5rem' }}>{h.roll.toFixed(2)}</td>
                    <td>{fmt(h.bet)}</td>
                    <td>{h.mode} {h.target}</td>
                    <td style={{ textAlign: 'right', paddingRight: '.5rem' }}>{h.payout > 0 ? `+${fmt(h.payout - h.bet)}` : `-${fmt(h.bet)}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
