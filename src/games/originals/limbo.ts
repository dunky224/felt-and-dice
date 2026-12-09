/**
 * Limbo, and the curve crash reuses. Published math (u = first uint32 of the stream):
 *   result (hundredths) = max(100, floor(99 × 2^32 / (2^32 − u)))      capped at 100,000,000 (1,000,000.00×)
 *   win if result ≥ target, pays target.
 *   P(result ≥ t) = floor(99 × 2^32 / t) / 2^32 ≈ 0.99 / (t/100)    → RTP 99% at every target (1% edge)
 *   result = 1.00× (an instant bust in crash) on 1 − floor(99 × 2^32 / 101) / 2^32 ≈ 1.98% of rounds.
 */
import type { RandomSource } from "../../fairness/index.js";
import { intParam } from "./common.js";

const TWO_32 = 0x1_0000_0000n;
export const LIMBO_MIN_TARGET = 101; // 1.01x in hundredths
export const LIMBO_MAX_TARGET = 100_000_000; // 1,000,000.00x
export const CURVE_CAP = 100_000_000n;

export interface LimboParams {
  /** Target multiplier in hundredths (250 = 2.50x). */
  target: number;
}

export interface LimboOutcome {
  /** Result multiplier in hundredths. */
  result: number;
  win: boolean;
}

export function parseLimboParams(raw: unknown): LimboParams {
  const r = (raw ?? {}) as Record<string, unknown>;
  return { target: intParam(r.target, "target", LIMBO_MIN_TARGET, LIMBO_MAX_TARGET) };
}

/** The 1%-edge curve, in hundredths. Shared with crash. */
export function curveFromUint32(u: number): bigint {
  if (!Number.isInteger(u) || u < 0 || u >= 0x1_0000_0000) throw new RangeError("u must be a uint32");
  const r = (99n * TWO_32) / (TWO_32 - BigInt(u));
  if (r < 100n) return 100n;
  return r > CURVE_CAP ? CURVE_CAP : r;
}

export function playLimbo(p: LimboParams, rng: RandomSource): { outcome: LimboOutcome; multiplierBps: bigint } {
  const result = curveFromUint32(rng.nextUint32());
  const win = result >= BigInt(p.target);
  return { outcome: { result: Number(result), win }, multiplierBps: win ? BigInt(p.target) * 100n : 0n };
}

/** Exact P(result ≥ t) as num / 2^32 — counts the uint32 values that reach t. */
export function curveSurvivalCount(t: number): bigint {
  if (t <= 100) return TWO_32;
  return (99n * TWO_32) / BigInt(t);
}

export function limboExactRtp(p: LimboParams): { num: bigint; den: bigint } {
  return { num: curveSurvivalCount(p.target) * BigInt(p.target), den: TWO_32 * 100n };
}
