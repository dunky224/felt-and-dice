import { useState, type ReactNode } from 'react'
import { api, type Beat, type Me } from '../api'
import { fmt } from '../types'

export function Shell({ me, beat, onBeat, onReminder, onHome, onAccount, onLogOut, children }: {
  me: Me; beat: Beat | null; onBeat: (b: Beat) => void; onReminder: (minutes: number | null) => void
  onHome: () => void; onAccount: () => void; onLogOut: () => void; children: ReactNode }) {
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
  return (
    <>
      <header style={{display:'flex',alignItems:'center',gap:'1rem',padding:'.8rem 1.5rem',borderBottom:'1px solid rgba(243,236,220,.15)',flexWrap:'wrap'}}>
        <button onClick={onHome} style={{background:'none',border:0,fontFamily:'var(--serif)',fontSize:'1.4rem'}}>Felt &amp; Dice</button>
        <span title="This game is for adults aged 18 and over. Chips have no cash value." style={{border:'1.5px solid var(--brass)',color:'var(--brass)',borderRadius:'var(--r-pill)',padding:'.1rem .6rem',fontWeight:650,fontSize:'.85rem'}}>18+</span>
        <span style={{color:'var(--ivory-dim)',fontSize:'.9rem'}}>Play money only</span>
        <div style={{marginLeft:'auto',display:'flex',gap:'1.5rem',alignItems:'center',flexWrap:'wrap'}}>
          <label style={{fontSize:'.9rem',color:'var(--ivory-dim)'}}>Remind me after{' '}
            <select value={me.reminderMinutes ?? ''} onChange={e => chooseReminder(e.target.value)}
              style={{background:'var(--felt)',color:'var(--ivory)',border:'1px solid var(--chalk)',borderRadius:6,padding:'.2rem'}}>
              <option value="">No reminder</option><option value="15">15 min</option><option value="30">30 min</option><option value="60">1 hour</option><option value="120">2 hours</option>
            </select></label>
          <span aria-label={`Played ${sessionMin} minutes this session, ${todayMin} today`}>Played <strong>{sessionMin} min</strong> <span style={{color:'var(--ivory-dim)'}}>({todayMin} today)</span></span>
          <span className="chipstack" aria-label={`${me.balance} chips`}>{fmt(me.balance)}</span>
          <button className="btn ghost" onClick={onAccount} style={{padding:'.3rem .9rem'}}>Account</button>
          <button className="btn ghost" onClick={onLogOut} style={{padding:'.3rem .9rem'}}>Log out</button>
        </div>
      </header>
      {due && (
        <div role="alert" style={{background:'var(--ivory)',color:'var(--ink)',padding:'.9rem 1.5rem',display:'flex',gap:'1rem',alignItems:'center',flexWrap:'wrap'}}>
          <span>{beat?.reminder.message}</span>
          <button className="btn" onClick={() => { ack(); onHome() }}>Back to lobby</button>
          <button className="btn ghost" style={{color:'var(--ink)',borderColor:'var(--ink)'}} onClick={ack}>Keep playing</button>
        </div>
      )}
      <main style={{maxWidth:1100,margin:'0 auto',padding:'2rem 1.5rem'}}>{children}</main>
    </>
  )
}
