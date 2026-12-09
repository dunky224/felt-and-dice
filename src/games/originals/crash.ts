/**
 * Crash. Published math:
 *   u          = first uint32 of HMAC-SHA256(roundSeed, `${salt}:0:0`)   (FairStream, nonce 0)
 *   crashPoint = limbo curve: max(1.00, ⌊99 × 2^32 / (2^32 − u)⌋ / 100), capped at 1,000,000×
 *   A cash-out at multiplier m wins iff m ≤ crashPoint and pays m. P(crashPoint ≥ m) = 0.99 / m,
 *   so every cash-out target returns 99%. Cash-outs below 1.01× are not accepted.
 *   Instant bust (crashPoint = 1.00×) ≈ 1.98% of rounds.
 * Timing (display and manual cash-out only, never the outcome):
 *   multiplier(t ms) = ⌊100 × e^(0.00006 t)⌋ hundredths: 2× at 11.6 s, 10× at 38 s, 100× at 77 s.
 */
import { FairStream } from "../../fairness/index.js";
import { CURVE_CAP, curveFromUint32 } from "./limbo.js";
import { intParam } from "./common.js";

export const CRASH_GROWTH_PER_MS = 0.00006;
export const CRASH_MIN_CASHOUT = 101;
export const CRASH_MAX_CASHOUT = Number(CURVE_CAP);

export function crashPointFor(roundSeed: string, salt: string): number {
  return Number(curveFromUint32(new FairStream({ serverSeed: roundSeed, clientSeed: salt, nonce: 0 }).nextUint32()));
}

/** Multiplier in hundredths after `ms` of running. */
export function multiplierAt(ms: number): number {
  if (ms <= 0) return 100;
  return Math.min(CRASH_MAX_CASHOUT, Math.floor(100 * Math.exp(CRASH_GROWTH_PER_MS * ms)));
}

/** First whole millisecond at which the displayed multiplier reaches `hundredths`. */
export function msToReach(hundredths: number): number {
  if (hundredths <= 100) return 0;
  let t = Math.max(0, Math.floor(Math.log(hundredths / 100) / CRASH_GROWTH_PER_MS) - 3);
  while (multiplierAt(t) < hundredths) t++;
  return t;
}

export function parseAutoCashout(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  return intParam(v, "autoCashout", CRASH_MIN_CASHOUT, CRASH_MAX_CASHOUT);
}

/** Settlement rule shared by the engine and the verifier. */
export function crashWins(cashedOutAt: number | null, crashPoint: number): boolean {
  return cashedOutAt !== null && cashedOutAt >= CRASH_MIN_CASHOUT && cashedOutAt <= crashPoint;
}
