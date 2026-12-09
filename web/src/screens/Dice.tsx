import { useEffect, useId, useState } from 'react'
import { api, ApiError } from '../api'
import { fmt } from '../types'

type Mode = 'under' | 'over'
interface Roll { id: number; roll: number; mode: Mode; target: number; bet: number; payout: number }
// The server rolls 0.00 to 99.99 and settles every bet; this screen only shows what it returns.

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
  const th = { padding: '.5rem .75rem', textAlign: 'left', fontWeight: 600, fontSize: '.78rem', color: 'var(--muted)', borderBottom: '1px solid var(--line)' } as const
  const td = { padding: '.55rem .75rem', borderBottom: '1px solid var(--line)' } as const
  const lo = mode === 'under' ? 1 : 2
  const hi = mode === 'under' ? 98 : 99

  return (
    <div>
      <h1>Dice</h1>
      <p className="hint" style={{ margin: '.25rem 0 1.25rem' }}>
        Pick a target, then roll over or under. The roll is 0.00 to 99.99. Return to player is 99%.
      </p>
      <div className="gamebox">
        <section className="controls" aria-label="Bet controls">
          <div className="seg" role="group" aria-label="Roll direction">
            {(['under', 'over'] as Mode[]).map(m => (
              <button key={m} type="button" aria-pressed={mode === m} onClick={() => { setMode(m); setTarget(t => Math.min(Math.max(t, m === 'under' ? 1 : 2), m === 'under' ? 98 : 99)) }}
                className={mode === m ? 'btn' : 'btn ghost'} style={{ textTransform: 'capitalize' }}>
                Roll {m}
              </button>
            ))}
          </div>

          <div>
            <label className="field" htmlFor={`${uid}-b`}>
              Bet (chips)
              <input id={`${uid}-b`} type="number" inputMode="numeric" min={1} max={balance} step={1} value={betText}
                onChange={e => setBetText(e.target.value)} aria-invalid={!betOk} aria-describedby={`${uid}-bh`} />
            </label>
            <p id={`${uid}-bh`} className="hint" style={{ marginTop: '.35rem' }}>
              {betOk ? `Pays ${fmt(payoutIfWin)} chips if you win.` : `Enter a whole number from 1 to ${fmt(balance)}.`}
            </p>
          </div>

          {error && <p role="alert" className="hint" style={{ color: 'var(--poppy)' }}>{error}</p>}
          <button type="button" className="btn block" onClick={roll} disabled={!betOk || busy}>Roll</button>
        </section>

        <section className="stage" aria-labelledby={`${uid}-res`}>
          <h2 id={`${uid}-res`} className="sr">Result</h2>
          <div aria-live="polite" role="status" style={{ display: 'grid', gap: '.75rem', justifyItems: 'center', alignContent: 'center', minHeight: 200, textAlign: 'center' }}>
            {last && digits ? (
              <>
                <div aria-hidden="true" style={{ display: 'flex', gap: '.5rem' }}>
                  {[...digits].map((d, i) => (
                    <span key={i} className="playcard" style={{ width: 'clamp(52px,13vw,84px)', height: 'clamp(72px,18vw,116px)', fontSize: 'clamp(2rem,7vw,3.2rem)' }}>{d}</span>
                  ))}
                </div>
                <p className="sr">Rolled {last.roll.toFixed(2)}</p>
                <p style={{ fontSize: '1.05rem', color: 'var(--muted)' }}>
                  {last.payout > 0 ? <>Won <strong style={{ color: 'var(--text)' }}>{fmt(last.payout)}</strong> chips</> : <>Lost <strong style={{ color: 'var(--text)' }}>{fmt(last.bet)}</strong> chips</>}
                </p>
              </>
            ) : (
              <p className="hint">Set your bet and roll.</p>
            )}
          </div>

          <div>
            <label htmlFor={`${uid}-t`} className="field" style={{ gridAutoFlow: 'column', justifyContent: 'space-between', alignItems: 'baseline' }}>
              <span>Target</span><strong style={{ fontSize: '1.4rem', color: 'var(--text)' }}>{target}</strong>
            </label>
            <input id={`${uid}-t`} type="range" min={lo} max={hi} step={1} value={target}
              onChange={e => setTarget(Number(e.target.value))}
              aria-valuetext={`Roll ${mode} ${target}`}
              style={{ width: '100%', height: 36, margin: '.35rem 0 0', cursor: 'pointer' }} />
            <div aria-hidden="true" className="hint" style={{ display: 'flex', justifyContent: 'space-between' }}><span>{lo}</span><span>{hi}</span></div>
          </div>

          <dl className="stats" style={{ margin: 0 }}>
            <div className="stat">
              <dt>Win chance</dt>
              <dd>{chance.toFixed(2)}%</dd>
            </div>
            <div className="stat">
              <dt>Payout multiplier</dt>
              <dd>{mult.toFixed(4)}x</dd>
            </div>
          </dl>
          <p className="hint">
            Wins when the roll is {mode === 'under' ? 'below' : 'at or above'} {target}.
          </p>
        </section>
      </div>

      <section aria-labelledby={`${uid}-h`} style={{ marginTop: '1.75rem' }}>
        <h2 id={`${uid}-h`} style={{ fontSize: '1.15rem', marginBottom: '.6rem' }}>Recent rolls</h2>
        {history.length === 0 ? <p className="hint">No rolls yet.</p> : (
          <div style={{ overflowX: 'auto', border: '1px solid var(--line)', borderRadius: 10, background: 'var(--panel)' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 420 }}>
              <thead>
                <tr>
                  <th scope="col" style={th}>Roll</th>
                  <th scope="col" style={th}>Bet</th>
                  <th scope="col" style={th}>Condition</th>
                  <th scope="col" style={{ ...th, textAlign: 'right' }}>Result</th>
                </tr>
              </thead>
              <tbody>
                {history.map(h => (
                  <tr key={h.id}>
                    <td style={td}>{h.roll.toFixed(2)}</td>
                    <td style={td}>{fmt(h.bet)}</td>
                    <td style={td}>{h.mode} {h.target}</td>
                    <td style={{ ...td, textAlign: 'right' }}>{h.payout > 0 ? `+${fmt(h.payout - h.bet)}` : `-${fmt(h.bet)}`}</td>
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
