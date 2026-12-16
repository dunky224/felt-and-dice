import type { Me } from '../api'
import { fmt, type GameId } from '../types'

const games: { id: GameId; name: string; glyph: string; blurb: string; rtp: string }[] = [
  { id: 'blackjack', name: 'Blackjack', glyph: 'A♠', blurb: 'Beat the dealer to 21. Strategy matters here.', rtp: 'Return to player about 99.5% with basic strategy' },
  { id: 'crash', name: 'Crash', glyph: '2.41×', blurb: 'Watch the multiplier climb and cash out when you choose.', rtp: 'Return to player 99.0%' },
  { id: 'arcade', name: 'Neon Arcade', glyph: '✦', blurb: 'Fifty bright wheels, slots, tile boards and target chases.', rtp: 'Return to player 95% to 98%, shown on every game' },
  { id: 'dice', name: 'Dice', glyph: '⚂', blurb: 'Pick a target, roll over or under. Odds shown up front.', rtp: 'Return to player 99.0%' },
]
export function Lobby({ me, onPlay, onClaim }: { me: Me; onPlay: (g: GameId) => void; onClaim: () => void }) {
  return (
    <div style={{ display: 'grid', gap: '1.5rem' }}>
      <div>
        <h1>Pull up a chair.</h1>
        <p className="hint" style={{ marginTop: '.4rem', maxWidth: '60ch' }}>Three tables and a fifty-game neon arcade, play chips only. Chips can’t be bought for cash or cashed out.</p>
      </div>
      <div className="tiles">
        {games.map(g => (
          <button key={g.id} onClick={() => onPlay(g.id)} className="tile">
            <span className="art" aria-hidden="true">{g.glyph}</span>
            <span className="meta"><strong>{g.name}</strong><span>{g.blurb}</span><span className="hint">{g.rtp}</span></span>
          </button>
        ))}
      </div>
      <section className="gamebox" style={{ gridTemplateColumns: '1fr', padding: '1rem 1.2rem', display: 'flex', gap: '1rem', alignItems: 'center', flexWrap: 'wrap' }}>
        <p>Daily top-up: <strong>{fmt(me.dailyTopUp.amount)} chips</strong>, once per UTC day.</p>
        <button className="btn ghost" onClick={onClaim} disabled={me.dailyTopUp.claimedToday}>{me.dailyTopUp.claimedToday ? 'Claimed today' : 'Claim top-up'}</button>
      </section>
    </div>
  )
}
