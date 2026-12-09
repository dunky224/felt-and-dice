import { useEffect, useState } from 'react'
import { api, ApiError, type BjAction, type BjView } from '../api'
import { fmt, toCard, type Card, type Suit } from '../types'

const SYMBOL: Record<Suit, string> = { S: '♠', H: '♥', D: '♦', C: '♣' }
const CHIPS = [10, 50, 100, 500]

function PlayingCard({ card }: { card: Card }) {
  if (card.faceDown) return <div className="playcard down" role="img" aria-label="Face-down card" />
  const red = card.suit === 'H' || card.suit === 'D'
  return (
    <div className={`playcard${red ? ' red' : ''}`} role="img" aria-label={`${card.rank} of ${{ S: 'spades', H: 'hearts', D: 'diamonds', C: 'clubs' }[card.suit]}`}>
      <span>{card.rank}{SYMBOL[card.suit]}</span>
    </div>
  )
}

function Hand({ label, cards, totalText }: { label: string; cards: Card[]; totalText: string }) {
  return (
    <section aria-label={label} style={{ minHeight: 150 }}>
      <h2 style={{ fontSize: '1.2rem', marginBottom: '.6rem' }}>{label} <span style={{ color: 'var(--brass)', fontFamily: 'var(--sans)', fontSize: '1rem' }}>{totalText}</span></h2>
      <div style={{ display: 'flex', gap: '.6rem', flexWrap: 'wrap', minHeight: 100 }}>
        {cards.map((c, i) => <PlayingCard key={i} card={c} />)}
      </div>
    </section>
  )
}

const OUTCOME: Record<string, string> = { blackjack: 'Blackjack pays 3 to 2.', win: 'Win.', push: 'Push. Your bet is returned.', lose: 'Lose.', bust: 'Bust.' }
const LABEL: Record<BjAction, string> = { hit: 'Hit', stand: 'Stand', double: 'Double', split: 'Split' }

export function Blackjack({ balance, setBalance }: { balance: number; setBalance: (n: number) => void }) {
  const [view, setView] = useState<BjView | null>(null)
  const [bet, setBet] = useState(10)
  const [betText, setBetText] = useState('10')
  const [message, setMessage] = useState('Choose a bet and press Deal.')
  const [busy, setBusy] = useState(false)

  const apply = (v: BjView) => {
    setView(v); setBalance(v.balance)
    if (v.phase === 'player') setMessage('Your move.')
    else {
      const paid = v.hands.reduce((n, h) => n + (h.payout ?? 0), 0)
      const net = paid - v.stake
      setMessage(`${v.hands.map(h => OUTCOME[h.outcome ?? 'lose']).join(' ')} ${net > 0 ? `You won ${fmt(net)} chips.` : net < 0 ? `You lost ${fmt(-net)} chips.` : 'No chips won or lost.'}`)
    }
  }
  const run = async (f: () => Promise<BjView>) => {
    if (busy) return
    setBusy(true)
    try { apply(await f()) } catch (e) { setMessage(e instanceof ApiError ? e.message : 'Something went wrong. Please try again.') } finally { setBusy(false) }
  }
  // Pick up a hand that was in progress when the page loaded.
  useEffect(() => { api.bjState().then(v => { if (v && v.phase === 'player') apply(v) }).catch(() => undefined) }, [])

  const playing = view?.phase === 'player'
  const canAfford = (n: number) => balance >= n
  const betOk = Number.isInteger(bet) && bet >= 1 && canAfford(bet)
  const odd = betOk && bet % 2 === 1
  const setBetBoth = (n: number) => { setBet(n); setBetText(String(n)) }
  const hands = view?.hands ?? []
  const legal = view?.legalActions ?? []
  const dealerCards: Card[] = view ? [...view.dealer.cards.map(toCard), ...Array.from({ length: view.dealer.hiddenCards }, () => ({ rank: '?', suit: 'S' as Suit, faceDown: true }))] : []
  const dealerTotal = !view ? '' : view.dealer.total !== null ? String(view.dealer.total) : 'showing one card'

  return (
    <div>
      <h1 style={{ fontSize: 'clamp(2rem,5vw,3.2rem)' }}>Blackjack</h1>
      <p style={{ color: 'var(--ivory-dim)', margin: '.5rem 0 1.5rem' }}>
        Six decks, dealer stands on all 17s, blackjack pays 3 to 2. About 99.5% returned with basic strategy. Chips are play money with no cash value.
      </p>
      <div className="table" style={{ display: 'grid', gap: '1.5rem', padding: 'clamp(1rem,4vw,2rem)' }}>
        <Hand label="Dealer" cards={dealerCards} totalText={dealerTotal} />
        <p role="status" aria-live="polite" style={{ textAlign: 'center', fontSize: '1.15rem', fontFamily: 'var(--serif)', minHeight: '1.6em' }}>{message}</p>
        {hands.length === 0 && <Hand label="You" cards={[]} totalText="" />}
        {hands.map((h, i) => (
          <Hand key={i} label={hands.length > 1 ? `Hand ${i + 1}${playing && i === view!.active ? ' (playing)' : ''}` : 'You'}
            cards={h.cards.map(toCard)} totalText={`${h.soft ? 'soft ' : ''}${h.total}${h.outcome ? `, ${h.outcome}` : ''}`} />
        ))}
        {!playing && (
          <fieldset style={{ border: 0, padding: 0 }}>
            <legend style={{ marginBottom: '.5rem', color: 'var(--ivory-dim)' }}>Bet</legend>
            <div style={{ display: 'flex', gap: '.6rem', flexWrap: 'wrap', alignItems: 'center' }}>
              {CHIPS.map(c => (
                <button key={c} className={`btn${bet === c ? '' : ' ghost'}`} aria-pressed={bet === c} disabled={!canAfford(c)} onClick={() => setBetBoth(c)}>
                  <span className="chipstack">{fmt(c)}</span>
                </button>
              ))}
              <label style={{ display: 'flex', gap: '.5rem', alignItems: 'center' }}>Other
                <input type="number" min={2} step={2} value={betText} aria-label="Custom bet in chips"
                  onChange={e => { setBetText(e.target.value); setBet(Math.floor(Number(e.target.value))) }}
                  style={{ width: 110, background: 'var(--felt)', color: 'var(--ivory)', border: '1px solid var(--chalk)', borderRadius: 8, padding: '.5rem', font: 'inherit' }} />
              </label>
            </div>
            {odd && (
              <p role="note" style={{ color: 'var(--ivory-dim)', marginTop: '.6rem', fontSize: '.9rem' }}>
                Even bets work best. Blackjack pays 3 to 2, and on an odd bet the half chip is rounded down.{' '}
                <button type="button" className="btn ghost" style={{ padding: '.1rem .7rem' }} onClick={() => setBetBoth(bet + 1)}>Make it {fmt(bet + 1)}</button>
              </p>
            )}
          </fieldset>
        )}
        {playing && <p>Bet in play: <span className="chipstack">{fmt(view!.stake)}</span></p>}
        <div style={{ display: 'flex', gap: '.6rem', flexWrap: 'wrap' }}>
          {!playing && <button className="btn" onClick={() => run(() => api.bjDeal(bet))} disabled={!betOk || busy}>Deal</button>}
          {(['hit', 'stand', 'double', 'split'] as BjAction[]).map(a => (
            <button key={a} className="btn" onClick={() => run(() => api.bjAction(a))}
              disabled={!playing || busy || !legal.includes(a) || ((a === 'double' || a === 'split') && !canAfford(hands[view!.active]?.stake ?? 0))}>{LABEL[a]}</button>
          ))}
        </div>
        {!betOk && !playing && <p style={{ color: 'var(--ivory-dim)' }}>Choose a whole bet between 1 and {fmt(balance)} chips.</p>}
      </div>
    </div>
  )
}
