/**
 * Dice: the server rolls a number from 00.00 to 99.99 (10,000 equally likely
 * outcomes). The player picks a target and whether to roll under or over it.
 *
 *   under: wins when roll <  target
 *   over:  wins when roll >= target
 *
 * Payout multiplier = (1 - house edge) / win chance, rounded down to 4 decimals,
 * so return to player is 99% for every target (slightly less after rounding).
 */
import { type RandomSource, randomInt } from "../rng/index.js";
import { assertChipAmount } from "./chips.js";

export const DICE_OUTCOMES = 10_000; // roll is 0..9999, shown as 00.00..99.99
export const DICE_HOUSE_EDGE_BPS = 100; // 1.00%
export const DICE_MIN_WIN_OUTCOMES = 100; // 1% win chance
export const DICE_MAX_WIN_OUTCOMES = 9_800; // 98% win chance
const BPS = 10_000;

export type DiceDirection = "under" | "over";

export interface DiceBet {
  stake: number;
  /** Target in hundredths, 1..9999 (e.g. 5000 = 50.00). */
  target: number;
  direction: DiceDirection;
}

export interface DiceResult {
  roll: number;
  win: boolean;
  /** Multiplier in basis points (19800 = 1.98x). */
  multiplierBps: number;
  /** Chips returned to the player, including the stake. 0 on a loss. */
  payout: number;
}

export function winningOutcomes(bet: Pick<DiceBet, "target" | "direction">): number {
  return bet.direction === "under" ? bet.target : DICE_OUTCOMES - bet.target;
}

export function validateDiceBet(bet: DiceBet): void {
  assertChipAmount(bet.stake, "stake");
  if (!Number.isInteger(bet.target) || bet.target < 1 || bet.target > DICE_OUTCOMES - 1) {
    throw new RangeError("target must be an integer from 1 to 9999");
  }
  if (bet.direction !== "under" && bet.direction !== "over") {
    throw new RangeError("direction must be 'under' or 'over'");
  }
  const w = winningOutcomes(bet);
  if (w < DICE_MIN_WIN_OUTCOMES || w > DICE_MAX_WIN_OUTCOMES) {
    throw new RangeError("win chance must be between 1% and 98%");
  }
}

export function diceMultiplierBps(bet: Pick<DiceBet, "target" | "direction">): number {
  const w = winningOutcomes(bet);
  return Math.floor(((BPS - DICE_HOUSE_EDGE_BPS) * DICE_OUTCOMES) / w);
}

export function rollDice(rng: RandomSource): number {
  return randomInt(rng, DICE_OUTCOMES);
}

export function isDiceWin(bet: Pick<DiceBet, "target" | "direction">, roll: number): boolean {
  return bet.direction === "under" ? roll < bet.target : roll >= bet.target;
}

/** Settle a bet against a given roll. Pure: no randomness. */
export function settleDice(bet: DiceBet, roll: number): DiceResult {
  validateDiceBet(bet);
  if (!Number.isInteger(roll) || roll < 0 || roll >= DICE_OUTCOMES) {
    throw new RangeError("roll out of range");
  }
  const multiplierBps = diceMultiplierBps(bet);
  const win = isDiceWin(bet, roll);
  const payout = win ? Math.floor((bet.stake * multiplierBps) / BPS) : 0;
  return { roll, win, multiplierBps, payout };
}

export function playDice(bet: DiceBet, rng: RandomSource): DiceResult {
  validateDiceBet(bet);
  return settleDice(bet, rollDice(rng));
}

/** Exact theoretical RTP for a bet shape, before per-stake rounding. */
export function diceTheoreticalRtp(bet: Pick<DiceBet, "target" | "direction">): number {
  return (winningOutcomes(bet) / DICE_OUTCOMES) * (diceMultiplierBps(bet) / BPS);
}

export function formatRoll(roll: number): string {
  return (roll / 100).toFixed(2).padStart(5, "0");
}
