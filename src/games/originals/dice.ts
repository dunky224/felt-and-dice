/**
 * Dice. Published math:
 *   roll = uniformInt(stream, 10000)          shown as 00.00–99.99 (rejection sampling, no bias)
 *   under T: win if roll < T      win outcomes = T
 *   over  T: win if roll >= T     win outcomes = 10000 − T
 *   multiplier (bps) = floor(9900 × 10000 / winOutcomes)      house edge 1.00%
 *   win chance 1.00%–98.00%
 * Exact RTP = winOutcomes / 10000 × multiplier ≤ 99%.
 */
import { uniformInt, type RandomSource } from "../../fairness/index.js";
import { BetValidationError, intParam } from "./common.js";

export const DICE_OUTCOMES = 10_000;
export const DICE_EDGE_BPS = 100;
export const DICE_MIN_WIN = 100;
export const DICE_MAX_WIN = 9_800;

export interface DiceParams {
  target: number;
  direction: "under" | "over";
}

export interface DiceOutcome {
  roll: number;
  win: boolean;
}

export function parseDiceParams(raw: unknown): DiceParams {
  const r = (raw ?? {}) as Record<string, unknown>;
  const target = intParam(r.target, "target", 1, DICE_OUTCOMES - 1);
  if (r.direction !== "under" && r.direction !== "over") throw new BetValidationError("direction must be under or over");
  const p: DiceParams = { target, direction: r.direction };
  const w = diceWinOutcomes(p);
  if (w < DICE_MIN_WIN || w > DICE_MAX_WIN) throw new BetValidationError("win chance must be between 1% and 98%");
  return p;
}

export function diceWinOutcomes(p: DiceParams): number {
  return p.direction === "under" ? p.target : DICE_OUTCOMES - p.target;
}

export function diceMultiplierBps(p: DiceParams): bigint {
  return BigInt(Math.floor(((10_000 - DICE_EDGE_BPS) * 10_000) / diceWinOutcomes(p)));
}

export function playDice(p: DiceParams, rng: RandomSource): { outcome: DiceOutcome; multiplierBps: bigint } {
  const roll = uniformInt(rng, DICE_OUTCOMES);
  const win = p.direction === "under" ? roll < p.target : roll >= p.target;
  return { outcome: { roll, win }, multiplierBps: win ? diceMultiplierBps(p) : 0n };
}

/** Exact RTP as a fraction num/den (no floats). */
export function diceExactRtp(p: DiceParams): { num: bigint; den: bigint } {
  return { num: BigInt(diceWinOutcomes(p)) * diceMultiplierBps(p), den: BigInt(DICE_OUTCOMES) * 10_000n };
}
