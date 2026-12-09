import { useCallback, useEffect, useState } from 'react'
import { api, ApiError, type Beat, type Me } from './api'
import { Shell } from './components/Shell'
import { Account } from './screens/Account'
import { Auth } from './screens/Auth'
import { Blackjack } from './screens/Blackjack'
import { Crash } from './screens/Crash'
import { Dice } from './screens/Dice'
import { Lobby } from './screens/Lobby'
import type { GameId } from './types'

type Screen = 'lobby' | 'account' | GameId

export default function App() {
  const [me, setMe] = useState<Me | null>(null)
  const [loading, setLoading] = useState(true)
  const [screen, setScreen] = useState<Screen>('lobby')
  const [beat, setBeat] = useState<Beat | null>(null)

  useEffect(() => { api.me().then(setMe).catch(() => setMe(null)).finally(() => setLoading(false)) }, [])

  // Counts active play time and checks the player's own reminder. Every 30 seconds while the tab is visible.
  useEffect(() => {
    if (!me) return
    const tick = () => { if (document.visibilityState === 'visible') api.heartbeat().then(setBeat).catch(e => { if (e instanceof ApiError && e.status === 401) setMe(null) }) }
    tick()
    const t = setInterval(tick, 30_000)
    return () => clearInterval(t)
  }, [me?.accountId])

  const setBalance = useCallback((balance: number) => setMe(m => (m ? { ...m, balance } : m)), [])
  const logOut = async () => { await api.logOut().catch(() => undefined); setMe(null); setBeat(null); setScreen('lobby') }

  if (loading) return <p style={{ padding: '2rem' }}>Loading…</p>
  if (!me) return <Auth onAuthed={m => { setMe(m); setScreen('lobby') }} />

  return (
    <Shell me={me} beat={beat} onBeat={setBeat} onReminder={minutes => setMe({ ...me, reminderMinutes: minutes })}
      onHome={() => setScreen('lobby')} onAccount={() => setScreen('account')} onLogOut={logOut}>
      {screen === 'lobby' ? <Lobby me={me} onPlay={setScreen} onClaim={async () => setMe(await api.topUp())} />
        : screen === 'account' ? <Account onDeleted={() => { setMe(null); setScreen('lobby') }} />
        : screen === 'blackjack' ? <Blackjack balance={me.balance} setBalance={setBalance} />
        : screen === 'crash' ? <Crash balance={me.balance} setBalance={setBalance} />
        : <Dice balance={me.balance} setBalance={setBalance} />}
    </Shell>
  )
}
