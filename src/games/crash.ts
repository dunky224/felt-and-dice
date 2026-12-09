/**
 * Crash: a multiplier rises from 1.00x and "crashes" at a point fixed by the
 * server RNG before the round starts. A player who cashes out at multiplier m
 * before the crash gets stake * m back; otherwise they lose the stake.
 *
 * Crash point (in hundredths) = max(100, floor(99 * 2^52 / (2^52 - h))), h uniform in [0, 2^52).
 * This gives P(crash >= m) = 0.99 / m for every m >= 1.00, so any cash-out
 * target returns 99% to the player (1% house edge). About 2% of rounds end
 * below 1.01x, the lowest allowed cash-out, so those rounds cannot be won.
 */
import { type RandomSource, randomUint52 } from "../rng/index.js";
import { assertChipAmount } from "./chips.js";

export const CRASH_HOUSE_EDGE_BPS = 100;
export const CRASH_MIN_CASHOUT = 101; // 1.01x, in hundredths
export const CRASH_MAX_CASHOUT = 100_000; // 1000.00x
/** Growth rate of the displayed multiplier, per millisecond. */
export const CRASH_GROWTH_PER_MS = 0.00006;

const TWO_52 = 2n ** 52n;

/** Crash point in hundredths (250 = 2.50x) from a 52-bit uniform integer. */
export function crashPointFromUint52(h: number): number {
  if (!Number.isSafeInteger(h) || h < 0 || BigInt(h) >= TWO_52) {
    throw new RangeError("h must be an integer in [0, 2^52)");
  }
  const numerator = BigInt(10_000 - CRASH_HOUSE_EDGE_BPS) * TWO_52; // 99.00 * 100
  const raw = numerator / (100n * (TWO_52 - BigInt(h)));
  const point = Number(raw);
  return Math.max(100, point);
}

export function generateCrashPoint(rng: RandomSource): number {
  return crashPointFromUint52(randomUint52(rng));
}

export interface CrashBet {
  stake: number;
  /** Cash-out multiplier in hundredths, or null if the player never cashed out. */
  cashoutAt: number | null;
}

export interface CrashResult {
  crashPoint: number;
  win: boolean;
  /** Multiplier actually paid, in hundredths; 0 on a loss. */
  paidMultiplier: number;
  payout: number;
}

export function validateCashout(cashoutAt: number): void {
  if (!Number.isInteger(cashoutAt) || cashoutAt < CRASH_MIN_CASHOUT || cashoutAt > CRASH_MAX_CASHOUT) {
    throw new RangeError(`cash-out must be between ${CRASH_MIN_CASHOUT / 100}x and ${CRASH_MAX_CASHOUT / 100}x`);
  }
}

/**
 * A cash-out at m wins when the round reaches m, i.e. crashPoint >= m.
 * Pure: the crash point was fixed before the round.
 */
export function settleCrash(bet: CrashBet, crashPoint: number): CrashResult {
  assertChipAmount(bet.stake, "stake");
  if (!Number.isInteger(crashPoint) || crashPoint < 100) throw new RangeError("invalid crash point");
  if (bet.cashoutAt === null) return { crashPoint, win: false, paidMultiplier: 0, payout: 0 };
  validateCashout(bet.cashoutAt);
  const win = crashPoint >= bet.cashoutAt;
  return {
    crashPoint,
    win,
    paidMultiplier: win ? bet.cashoutAt : 0,
    payout: win ? Math.floor((bet.stake * bet.cashoutAt) / 100) : 0,
  };
}

/** Displayed multiplier (hundredths) after `ms` milliseconds of flight. */
export function multiplierAtMs(ms: number): number {
  if (ms <= 0) return 100;
  return Math.floor(100 * Math.exp(CRASH_GROWTH_PER_MS * ms));
}

/** First millisecond at which the displayed multiplier reaches `multiplier` (hundredths). */
export function msToReach(multiplier: number): number {
  if (multiplier <= 100) return 0;
  let ms = Math.ceil(Math.log(multiplier / 100) / CRASH_GROWTH_PER_MS);
  // Correct for floating-point drift so multiplierAtMs(ms) >= multiplier exactly.
  while (multiplierAtMs(ms) < multiplier) ms += 1;
  while (ms > 0 && multiplierAtMs(ms - 1) >= multiplier) ms -= 1;
  return ms;
}

/**
 * Resolve a manual cash-out request using the server clock. The multiplier is
 * the one displayed when the server received the request, capped at the max.
 * Returns null if the round had already crashed (displayed value passed the
 * crash point) or the multiplier is still below the minimum cash-out.
 * Consistent with settleCrash: cashing out exactly at the crash point wins.
 */
export function cashoutFromElapsedMs(elapsedMs: number, crashPoint: number): number | null {
  const m = Math.min(multiplierAtMs(elapsedMs), CRASH_MAX_CASHOUT);
  if (m > crashPoint) return null;
  return m >= CRASH_MIN_CASHOUT ? m : null;
}

export function crashTheoreticalRtp(cashoutAt: number): number {
  validateCashout(cashoutAt);
  // P(crash >= m) = 0.99 / (m/100), payout m/100.
  return (10_000 - CRASH_HOUSE_EDGE_BPS) / 10_000;
}
