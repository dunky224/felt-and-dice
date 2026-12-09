import type { Me } from '../api'
import { fmt, type GameId } from '../types'

const games: { id: GameId; name: string; blurb: string; rtp: string }[] = [
  { id: 'blackjack', name: 'Blackjack', blurb: 'Beat the dealer to 21. Strategy matters here.', rtp: 'Return to player about 99.5% with basic strategy' },
  { id: 'crash', name: 'Crash', blurb: 'Watch the multiplier climb and cash out when you choose.', rtp: 'Return to player 99.0%' },
  { id: 'dice', name: 'Dice', blurb: 'Pick a target, roll over or under. Odds shown up front.', rtp: 'Return to player 99.0%' },
]
export function Lobby({ me, onPlay, onClaim }: { me: Me; onPlay: (g: GameId) => void; onClaim: () => void }) {
  return (
    <div>
      <h1 style={{fontSize:'clamp(2.4rem,6vw,4.2rem)',maxWidth:'14ch'}}>Pull up a chair.</h1>
      <p style={{color:'var(--ivory-dim)',maxWidth:'46ch',margin:'1rem 0 2rem'}}>Three tables, play chips only. Chips can’t be bought for cash or cashed out.</p>
      <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(260px,1fr))',gap:'1.5rem'}}>
        {games.map((g, i) => (
          <button key={g.id} onClick={() => onPlay(g.id)} className="table" style={{textAlign:'left',padding:'1.5rem',transform:`rotate(${[-1,0.6,-0.4][i]}deg)`,minHeight:220}}>
            <h2 style={{fontSize:'2rem'}}>{g.name}</h2>
            <p style={{margin:'.6rem 0',color:'var(--ivory)'}}>{g.blurb}</p>
            <p style={{color:'var(--brass)',fontSize:'.9rem'}}>{g.rtp}</p>
          </button>
        ))}
      </div>
      <section style={{marginTop:'2.5rem',display:'flex',gap:'1rem',alignItems:'center',flexWrap:'wrap'}}>
        <p>Daily top-up: <strong>{fmt(me.dailyTopUp.amount)} chips</strong>, once per UTC day.</p>
        <button className="btn ghost" onClick={onClaim} disabled={me.dailyTopUp.claimedToday}>{me.dailyTopUp.claimedToday ? 'Claimed today' : 'Claim top-up'}</button>
      </section>
    </div>
  )
}
