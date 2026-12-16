import { useState, type ReactNode } from 'react'
import { api, type Beat, type Me } from '../api'
import { fmt, type GameId } from '../types'

export type Screen = 'lobby' | 'account' | 'arcade' | GameId
const NAV: { id: Screen; label: string }[] = [
  { id: 'lobby', label: 'Lobby' }, { id: 'blackjack', label: 'Blackjack' }, { id: 'crash', label: 'Crash' }, { id: 'dice', label: 'Dice' }, { id: 'arcade', label: 'Neon Arcade' },
]

export function Shell({ me, beat, screen, onNavigate, onBeat, onReminder, onLogOut, children }: {
  me: Me; beat: Beat | null; screen: Screen; onNavigate: (s: Screen) => void; onBeat: (b: Beat) => void
  onReminder: (minutes: number | null) => void; onLogOut: () => void; children: ReactNode }) {
  const [dismissed, setDismissed] = useState(false)
  const sessionMin = beat ? Math.floor(beat.currentSessionMs / 60000) : 0
  const todayMin = beat ? Math.floor(beat.todayMs / 60000) : 0
  const due = !!beat?.reminder.due && !dismissed
  const chooseReminder = async (value: string) => {
    const minutes = value ? Number(value) : null
    setDismissed(false)
    const r = await api.setReminder(minutes)
    onReminder(minutes)
    if (beat) onBeat({ ...beat, reminder: r })
  }
  const ack = async () => { const r = await api.ackReminder(); if (beat) onBeat({ ...beat, reminder: r }); setDismissed(true) }
  const link = (id: Screen, label: string) => (
    <a key={id} href={`#/${id}`} aria-current={screen === id ? 'page' : undefined} onClick={e => { e.preventDefault(); onNavigate(id) }}>{label}</a>
  )
  return (
    <div className="app">
      <header className="topbar">
        <button className="brand" onClick={() => onNavigate('lobby')}>Felt &amp; Dice</button>
        <span className="badge18" title="This game is for adults aged 18 and over. Chips have no cash value.">18+</span>
        <span className="hint">Play money only</span>
        <div className="grow">
          <label className="hint">Remind me after{' '}
            <select value={me.reminderMinutes ?? ''} onChange={e => chooseReminder(e.target.value)}>
              <option value="">No reminder</option><option value="15">15 min</option><option value="30">30 min</option><option value="60">1 hour</option><option value="120">2 hours</option>
            </select></label>
          <span aria-label={`Played ${sessionMin} minutes this session, ${todayMin} today`}>Played <strong>{sessionMin} min</strong> <span className="hint">({todayMin} today)</span></span>
          <span className="wallet chipstack" aria-label={`${me.balance} chips`}>{fmt(me.balance)}</span>
          <button className="btn ghost" onClick={() => onNavigate('account')} style={{ padding: '.3rem .8rem' }}>Account</button>
          <button className="btn ghost" onClick={onLogOut} style={{ padding: '.3rem .8rem' }}>Log out</button>
        </div>
      </header>
      {due && (
        <div role="alert" className="reminder">
          <span>{beat?.reminder.message}</span>
          <button className="btn" onClick={() => { ack(); onNavigate('lobby') }}>Back to lobby</button>
          <button className="btn ghost" onClick={ack}>Keep playing</button>
        </div>
      )}
      <nav className="sidebar" aria-label="Games">
        {NAV.map(n => link(n.id, n.label))}
        <div className="sep" />
        {link('account', 'Your account')}
        <p className="note">Adults 18+. Chips are play money: no purchases, no cash-out.</p>
      </nav>
      <main className="content">{children}</main>
    </div>
  )
}
