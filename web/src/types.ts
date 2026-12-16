import type { SrvCard } from './api'
export type Suit = 'S' | 'H' | 'D' | 'C'
export interface Card { rank: string; suit: Suit; faceDown?: boolean }
export type GameId = 'blackjack' | 'crash' | 'dice' | 'arcade'
export const fmt = (n: number) => n.toLocaleString('en-GB')
const RANKS = ['', 'A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']
export const toCard = (c: SrvCard): Card => ({ rank: RANKS[c.rank]!, suit: c.suit })
