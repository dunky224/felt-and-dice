export class ApiError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code }
}

async function call<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method, credentials: 'same-origin',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? 'Something went wrong. Please try again.')
  return data as T
}
const get = <T,>(p: string) => call<T>(p, 'GET')
const post = <T,>(p: string, b: unknown = {}) => call<T>(p, 'POST', b)

export interface Me {
  accountId: string; displayName: string; balance: number
  dailyTopUp: { amount: number; claimedToday: boolean }; startingBalance: number; reminderMinutes: number | null
}
export interface Reminder { enabled: boolean; due: boolean; message: string | null }
export interface Beat { todayMs: number; currentSessionMs: number; reminder: Reminder }

export interface SrvCard { rank: number; suit: 'S' | 'H' | 'D' | 'C' }
export type BjAction = 'hit' | 'stand' | 'double' | 'split'
export interface BjHand { cards: SrvCard[]; total: number; soft: boolean; stake: number; doubled: boolean; done: boolean; outcome?: 'blackjack' | 'win' | 'push' | 'lose' | 'bust'; payout?: number }
export interface BjView {
  phase: 'player' | 'settled'; roundId: string; balance: number; stake: number; active: number; legalActions: BjAction[]
  dealer: { cards: SrvCard[]; hiddenCards: number; total: number | null }; hands: BjHand[]
}
export interface CrashView {
  roundId: string; status: 'live' | 'crashed' | 'cashed_out'; stake: number; startedAtMs: number; serverNowMs: number
  growthPerMs: number; crashPoint: number | null; cashedOutAt: number | null; payout: number | null; balance: number
}
export interface DiceView { roll: number; rollText: string; win: boolean; multiplierBps: number; stake: number; payout: number; balance: number }

export type ArcadeMechanic = 'wheel' | 'reels' | 'tiles' | 'orbit'
export interface ArcadeGame {
  id: string; name: string; blurb: string; mechanic: ArcadeMechanic; rtpBps: number
  theme: { hue: number; hue2: number; glyph: string }
  exactRtp: { num: number; den: number }
  slots?: number[]; cols?: number
  reels?: { glyph: string; weight: number; tripleBps: number }[]; pairBps?: number
  orbit?: { minBps: number; maxBps: number; space: number }
}
export interface ArcadeView { game: string; outcome: Record<string, unknown>; multiplierBps: number; win: boolean; stake: number; payout: number; balance: number }

export const api = {
  arcadeGames: () => get<ArcadeGame[]>('/api/arcade/games'),
  arcadePlay: (game: string, stake: number, params: Record<string, unknown>) => post<ArcadeView>('/api/arcade/play', { game, stake, params }),
  me: () => get<Me>('/api/me'),
  signUp: (b: { email: string; password: string; displayName: string; dateOfBirth: string }) => post<Me>('/api/signup', b),
  logIn: (email: string, password: string) => post<Me>('/api/login', { email, password }),
  logOut: () => post('/api/logout'),
  resetRequest: (email: string) => post('/api/password-reset/request', { email }),
  resetConfirm: (token: string, password: string) => post('/api/password-reset/confirm', { token, password }),
  topUp: () => post<Me>('/api/topup'),
  heartbeat: () => post<Beat>('/api/heartbeat'),
  setReminder: (minutes: number | null) => post<Reminder>('/api/reminder', { minutes }),
  ackReminder: () => post<Reminder>('/api/reminder/ack'),
  exportData: () => get<object>('/api/account/export'),
  deleteAccount: (password: string) => post('/api/account/delete', { password }),
  dice: (stake: number, target: number, direction: 'under' | 'over') => post<DiceView>('/api/dice/roll', { stake, target, direction }),
  diceQuote: (target: number, direction: 'under' | 'over') => get<{ winOutcomes: number; multiplierBps: number }>(`/api/dice/quote?target=${target}&direction=${direction}`),
  crashState: () => get<CrashView | null>('/api/crash/state'),
  crashStart: (stake: number) => post<CrashView>('/api/crash/start', { stake }),
  crashCashOut: () => post<CrashView>('/api/crash/cashout'),
  bjState: () => get<BjView | null>('/api/blackjack/state'),
  bjDeal: (stake: number) => post<BjView>('/api/blackjack/deal', { stake }),
  bjAction: (action: BjAction) => post<BjView>('/api/blackjack/action', { action }),
}
