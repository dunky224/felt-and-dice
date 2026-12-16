import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react'
import { api, ApiError, type ArcadeGame, type ArcadeMechanic, type ArcadeView } from '../api'
import { fmt } from '../types'

// Every spin is settled by the server; these screens only draw what it returns. Motion is short and
// slow (no flashing faster than once per second) and is skipped entirely under prefers-reduced-motion.
const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
const wait = (ms: number) => (reduced() ? Promise.resolve() : new Promise<void>(r => setTimeout(r, ms)))
const x = (bps: number) => `${(bps / 10000).toFixed(2)}x`
const theme = (g: ArcadeGame) => ({ '--h1': g.theme.hue, '--h2': g.theme.hue2 }) as CSSProperties
const KINDS: Record<ArcadeMechanic, string> = { wheel: 'Prize wheels', reels: 'Three-reel slots', tiles: 'Pick a tile', orbit: 'Target chase' }
const winChance = (g: ArcadeGame, targetBps: number) => Math.floor((g.orbit!.space * g.rtpBps) / targetBps) / g.orbit!.space

export function Arcade({ balance, setBalance }: { balance: number; setBalance: (n: number) => void }) {
  const [games, setGames] = useState<ArcadeGame[] | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [kind, setKind] = useState<ArcadeMechanic | 'all'>('all')
  const [error, setError] = useState('')
  useEffect(() => { api.arcadeGames().then(setGames).catch(() => setError('The arcade could not be loaded.')) }, [])
  const open = games?.find(g => g.id === openId)
  if (error) return <p role="alert" className="hint">{error}</p>
  if (!games) return <p role="status">Loading…</p>
  if (open) return <Play key={open.id} game={open} balance={balance} setBalance={setBalance} onBack={() => setOpenId(null)} />
  return (
    <div>
      <h1>Neon Arcade</h1>
      <p className="hint" style={{ margin: '.25rem 0 1rem', maxWidth: '62ch' }}>
        Fifty games in four styles. The odds and return to player are shown on every game. Chips have no cash value.
      </p>
      <div className="seg arcade-filter" role="group" aria-label="Game style">
        {(['all', 'wheel', 'reels', 'tiles', 'orbit'] as const).map(k => (
          <button key={k} type="button" aria-pressed={kind === k} className={kind === k ? 'btn' : 'btn ghost'} onClick={() => setKind(k)}>{k === 'all' ? `All ${games.length}` : KINDS[k]}</button>
        ))}
      </div>
      <ul className="tiles neon-tiles" style={{ listStyle: 'none', padding: 0, marginTop: '1rem' }}>
        {games.filter(g => kind === 'all' || g.mechanic === kind).map(g => (
          <li key={g.id}>
            <button type="button" className="tile neon" style={theme(g)} onClick={() => setOpenId(g.id)}>
              <span className="art" aria-hidden="true">{g.theme.glyph}</span>
              <span className="meta"><strong>{g.name}</strong><span>{g.blurb}</span><span className="hint">{KINDS[g.mechanic]} · RTP {(g.exactRtp.num / g.exactRtp.den * 100).toFixed(2)}%</span></span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function Play({ game, balance, setBalance, onBack }: { game: ArcadeGame; balance: number; setBalance: (n: number) => void; onBack: () => void }) {
  const uid = useId()
  const [betText, setBetText] = useState('10')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [last, setLast] = useState<ArcadeView | null>(null)
  const [shown, setShown] = useState<ArcadeView | null>(null) // result after the animation has finished
  const [history, setHistory] = useState<ArcadeView[]>([])
  const [pick, setPick] = useState(0)
  const [targetText, setTargetText] = useState('2')
  const bet = Math.floor(Number(betText))
  const betOk = Number.isFinite(bet) && bet >= 1 && bet <= balance
  const targetBps = Math.round(Number(targetText) * 10000)
  const targetOk = game.mechanic !== 'orbit' || (targetBps >= game.orbit!.minBps && targetBps <= game.orbit!.maxBps)
  const [spinKey, setSpinKey] = useState(0)

  const go = async () => {
    if (!betOk || !targetOk || busy) return
    setBusy(true); setError(''); setShown(null)
    try {
      const params = game.mechanic === 'tiles' ? { pick } : game.mechanic === 'orbit' ? { targetBps } : {}
      const r = await api.arcadePlay(game.id, bet, params)
      setLast(r); setSpinKey(k => k + 1)
      await wait(game.mechanic === 'wheel' ? 3200 : game.mechanic === 'reels' ? 1500 : 700)
      setShown(r); setBalance(r.balance); setHistory(h => [r, ...h].slice(0, 12))
    } catch (e) { setError(e instanceof ApiError ? e.message : 'That round could not be completed.') }
    finally { setBusy(false) }
  }

  const rtp = (game.exactRtp.num / game.exactRtp.den * 100).toFixed(2)
  const outcomeText = shown
    ? shown.payout > shown.stake ? `Won ${fmt(shown.payout - shown.stake)} chips at ${x(shown.multiplierBps)}`
      : shown.payout > 0 ? `Returned ${fmt(shown.payout)} of ${fmt(shown.stake)} chips at ${x(shown.multiplierBps)}`
      : `Lost ${fmt(shown.stake)} chips`
    : busy ? 'Playing…' : 'Set your bet and play.'

  return (
    <div className="neon-game" style={theme(game)}>
      <button type="button" className="btn ghost" onClick={onBack}>← All arcade games</button>
      <h1 className="neon-title" style={{ marginTop: '.75rem' }}>{game.name}</h1>
      <p className="hint" style={{ margin: '.25rem 0 1.25rem' }}>{game.blurb} {KINDS[game.mechanic]}. Return to player {game.mechanic === 'orbit' ? `up to ${rtp}%` : `${rtp}%`}.</p>
      <div className="gamebox neon-box">
        <section className="controls" aria-label="Bet controls">
          <label className="field" htmlFor={`${uid}-b`}>Bet (chips)
            <input id={`${uid}-b`} type="number" inputMode="numeric" min={1} max={balance} step={1} value={betText} onChange={e => setBetText(e.target.value)} aria-invalid={!betOk} />
          </label>
          {!betOk && <p className="hint">Enter a whole number from 1 to {fmt(balance)}.</p>}
          {game.mechanic === 'orbit' && (
            <div>
              <label className="field" htmlFor={`${uid}-t`}>Target multiplier
                <input id={`${uid}-t`} type="number" min={1.02} max={100} step={0.01} value={targetText} onChange={e => setTargetText(e.target.value)} aria-invalid={!targetOk} />
              </label>
              <p className="hint" style={{ marginTop: '.35rem' }}>
                {targetOk ? `Win chance ${(winChance(game, targetBps) * 100).toFixed(2)}%. Pays ${fmt(Math.floor(bet * targetBps / 10000) || 0)} chips on a win.` : 'Pick a target from 1.02x to 100x.'}
              </p>
            </div>
          )}
          {game.mechanic === 'tiles' && <p className="hint">Choose a tile on the board, then play. Selected tile: {pick + 1}.</p>}
          {error && <p role="alert" className="hint" style={{ color: 'var(--poppy)' }}>{error}</p>}
          <button type="button" className="btn block neon-btn" onClick={go} disabled={!betOk || !targetOk || busy}>{game.mechanic === 'wheel' ? 'Spin' : game.mechanic === 'reels' ? 'Spin reels' : game.mechanic === 'tiles' ? 'Reveal' : 'Launch'}</button>
        </section>
        <section className="stage neon-stage" aria-label="Game">
          <div className="neon-art">
            {game.mechanic === 'wheel' && <Wheel game={game} result={last} spinKey={spinKey} />}
            {game.mechanic === 'reels' && <Reels game={game} result={last} spinKey={spinKey} busy={busy && !shown} />}
            {game.mechanic === 'tiles' && <Tiles game={game} pick={pick} setPick={setPick} result={shown} disabled={busy} />}
            {game.mechanic === 'orbit' && <Orbit game={game} result={shown} busy={busy} targetBps={targetBps} />}
          </div>
          <p role="status" aria-live="polite" className={'neon-result' + (shown && shown.payout > shown.stake ? ' win' : '')}>{outcomeText}</p>
          <Paytable game={game} />
        </section>
      </div>
      <section aria-labelledby={`${uid}-h`} style={{ marginTop: '1.5rem' }}>
        <h2 id={`${uid}-h`} style={{ fontSize: '1.1rem', marginBottom: '.5rem' }}>Recent rounds</h2>
        {history.length === 0 ? <p className="hint">No rounds yet.</p> : (
          <ol className="neon-history">
            {history.map((h, i) => <li key={history.length - i}>{fmt(h.stake)} chips at {x(h.multiplierBps)}: {h.payout > h.stake ? `+${fmt(h.payout - h.stake)}` : `-${fmt(h.stake - h.payout)}`}</li>)}
          </ol>
        )}
      </section>
    </div>
  )
}

function Paytable({ game }: { game: ArcadeGame }) {
  const rows = useMemo<(readonly [string, string])[] | null>(() => {
    if (game.slots) {
      const c = new Map<number, number>()
      game.slots.forEach(s => c.set(s, (c.get(s) ?? 0) + 1))
      return [...c.entries()].sort((a, b) => b[0] - a[0]).map(([m, n]) => [x(m), `${n} of ${game.slots!.length}`] as const)
    }
    if (game.reels) {
      const tot = game.reels.reduce((a, r) => a + r.weight, 0)
      const lines: (readonly [string, string])[] = [...game.reels].sort((a, b) => b.tripleBps - a.tripleBps)
        .map(r => [`${r.glyph} ${r.glyph} ${r.glyph}`, `${x(r.tripleBps)} (${(Math.pow(r.weight / tot, 3) * 100).toFixed(2)}%)`] as const)
      lines.push(['Any pair', x(game.pairBps!)])
      return lines
    }
    return null
  }, [game])
  return (
    <details className="neon-pay">
      <summary>Odds and payouts</summary>
      {rows ? (
        <table><thead><tr><th scope="col">{game.reels ? 'Line' : 'Multiplier'}</th><th scope="col">{game.reels ? 'Pays' : 'Slots'}</th></tr></thead>
          <tbody>{rows.map(([a, b]) => <tr key={a}><td>{a}</td><td>{b}</td></tr>)}</tbody></table>
      ) : <p className="hint">You pick a target. The win chance is 1,000,000 outcomes × {(game.rtpBps / 100).toFixed(0)}% ÷ target, rounded down, so return never exceeds {(game.rtpBps / 100).toFixed(0)}%.</p>}
      <p className="hint">Every outcome is drawn on the server. Payouts round down to whole chips.</p>
    </details>
  )
}

const slotColor = (m: number, g: ArcadeGame, i: number) => m === 0 ? `hsl(${g.theme.hue} 35% 14%)` : m < 10000 ? `hsl(${g.theme.hue2} 70% 34%)` : `hsl(${i % 2 ? g.theme.hue : g.theme.hue2} 100% ${m >= 100000 ? 70 : 58}%)`

function Wheel({ game, result, spinKey }: { game: ArcadeGame; result: ArcadeView | null; spinKey: number }) {
  const slots = game.slots!, n = slots.length, R = 100, step = 360 / n
  const rot = useRef(0)
  const lastKey = useRef(0)
  if (result && spinKey > 0 && spinKey !== lastKey.current) {
    lastKey.current = spinKey
    // Land the winning segment under the pointer, always turning forward (clockwise) by whole extra turns.
    const land = 360 - (((result.outcome.segment as number) + 0.5) * step) // angle (mod 360) that puts the segment at the top
    const base = Math.ceil(rot.current / 360) * 360
    rot.current = base + land + (reduced() ? 0 : 360 * 5)
  }
  const pt = (a: number, r: number) => [Math.sin((a * Math.PI) / 180) * r, -Math.cos((a * Math.PI) / 180) * r] as const
  return (
    <svg viewBox="-110 -118 220 228" className="wheel" role="img" aria-label={`${game.name} wheel with ${n} segments`}>
      <g className="wheel-spin" style={{ transform: `rotate(${rot.current}deg)` }}>
        {slots.map((m, i) => {
          const [x1, y1] = pt(i * step, R), [x2, y2] = pt((i + 1) * step, R), [tx, ty] = pt((i + 0.5) * step, R * 0.78)
          return (
            <g key={i}>
              <path d={`M0 0 L${x1} ${y1} A${R} ${R} 0 0 1 ${x2} ${y2} Z`} fill={slotColor(m, game, i)} stroke="#05070b" strokeWidth="1" />
              {m > 0 && <text x={tx} y={ty} fontSize={n > 14 ? 6 : 8} fontWeight="700" textAnchor="middle" dominantBaseline="middle" fill={m < 10000 ? '#fff' : '#0a0e14'} transform={`rotate(${(i + 0.5) * step} ${tx} ${ty})`}>{(m / 10000).toFixed(m >= 100000 ? 0 : 1)}x</text>}
            </g>
          )
        })}
      </g>
      <circle r="9" fill="#05070b" stroke={`hsl(${game.theme.hue} 100% 65%)`} strokeWidth="2" />
      <path d="M-7 -104 L7 -104 L0 -88 Z" fill="#fff" stroke={`hsl(${game.theme.hue} 100% 65%)`} strokeWidth="2" />
    </svg>
  )
}

function Reels({ game, result, spinKey, busy }: { game: ArcadeGame; result: ArcadeView | null; spinKey: number; busy: boolean }) {
  const syms = game.reels!
  const spin = (result?.outcome.reels as number[] | undefined) ?? [0, 0, 0]
  return (
    <div className="reels" role="img" aria-label={result ? `Reels: ${spin.map(i => syms[i]!.glyph).join(' ')}` : 'Three reels'}>
      {[0, 1, 2].map(i => (
        <div key={`${spinKey}-${i}`} className={'reel' + (busy ? ' spinning' : '')} style={{ animationDelay: `${i * 0.12}s` }}>
          <span>{result ? syms[spin[i]!]!.glyph : syms[i]!.glyph}</span>
        </div>
      ))}
    </div>
  )
}

function Tiles({ game, pick, setPick, result, disabled }: { game: ArcadeGame; pick: number; setPick: (n: number) => void; result: ArcadeView | null; disabled: boolean }) {
  const board = result?.outcome.board as number[] | undefined
  return (
    <div className="tilegrid" role="radiogroup" aria-label="Choose a tile" style={{ gridTemplateColumns: `repeat(${game.cols}, minmax(0, 1fr))` }}>
      {game.slots!.map((_, i) => {
        const m = board?.[i]
        return (
          <button key={i} type="button" role="radio" aria-checked={pick === i} aria-label={board ? `Tile ${i + 1}: ${x(m!)}` : `Tile ${i + 1}`} disabled={disabled}
            className={'ntile' + (pick === i ? ' picked' : '') + (board ? ' open' : '') + (board && m! > 0 ? ' hot' : '')} onClick={() => setPick(i)}>
            {board ? (m! > 0 ? x(m!) : '·') : game.theme.glyph}
          </button>
        )
      })}
    </div>
  )
}

function Orbit({ game, result, busy, targetBps }: { game: ArcadeGame; result: ArcadeView | null; busy: boolean; targetBps: number }) {
  const o = result?.outcome as { roll: number; winOutcomes: number; win: boolean } | undefined
  const space = game.orbit!.space
  const pct = (v: number) => `${Math.min(100, Math.max(0, (v / space) * 100))}%`
  const ok = Number.isFinite(targetBps) && targetBps >= game.orbit!.minBps && targetBps <= game.orbit!.maxBps
  const threshold = o ? o.winOutcomes : ok ? Math.floor((space * game.rtpBps) / targetBps) : 0
  return (
    <div className="orbit" role="img" aria-label={o ? `Roll ${o.roll.toLocaleString('en-GB')} out of ${space.toLocaleString('en-GB')}; wins below ${o.winOutcomes.toLocaleString('en-GB')}` : 'Win zone shown on the track'}>
      <div className="track">
        <div className="zone" style={{ width: pct(threshold) }} />
        {o && <div className={'comet' + (o.win ? ' win' : '')} style={{ left: pct(o.roll) }} />}
        {busy && <div className="comet idle" />}
      </div>
      <p className="hint" style={{ textAlign: 'center' }}>{o ? `Rolled ${o.roll.toLocaleString('en-GB')} of ${space.toLocaleString('en-GB')}. Win zone is below ${o.winOutcomes.toLocaleString('en-GB')}.` : 'The glowing zone is your winning range.'}</p>
    </div>
  )
}
