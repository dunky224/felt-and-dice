/**
 * Plinko. Published math:
 *   rows n ∈ 8..16, risk ∈ low | medium | high.
 *   Path: for each row, uniformInt(stream, 2): 1 = right. Slot k = number of rights (0..n).
 *   P(k) = C(n, k) / 2^n.
 *   Payout table (hundredths): shape w(k) = g^|2k − n| with g = 1.18 (low), 1.42 (medium), 1.78 (high);
 *   multiplier(k) = ⌊s × w(k)⌋ / 100, where s is the largest scale (found by bisection) such that
 *   Σ P(k) × multiplier(k) ≤ 0.99; then, from the centre outwards, each mirrored pair of slots gets
 *   +0.01× for as long as the total stays ≤ 0.99. So RTP ≤ 99% exactly, and within 2/2^n of it.
 *   The generated tables are committed as integers in plinko-tables.ts; play and verification only read
 *   those, so no floating-point difference between engines can change a payout.
 */
import { uniformInt, type RandomSource } from "../../fairness/index.js";
import { BetValidationError, intParam } from "./common.js";
import { PLINKO_TABLES } from "./plinko-tables.js";

export const PLINKO_MIN_ROWS = 8;
export const PLINKO_MAX_ROWS = 16;
export const RISKS = ["low", "medium", "high"] as const;
export type PlinkoRisk = (typeof RISKS)[number];
export const GROWTH: Record<PlinkoRisk, number> = { low: 1.18, medium: 1.42, high: 1.78 };
const TARGET_NUM = 99n; // RTP ≤ 99/100

export interface PlinkoParams {
  rows: number;
  risk: PlinkoRisk;
}

export interface PlinkoOutcome {
  /** Direction per row, 0 = left, 1 = right. */
  path: number[];
  slot: number;
}

function binomials(n: number): bigint[] {
  const out = [1n];
  for (let k = 1; k <= n; k++) out.push((out[k - 1]! * BigInt(n - k + 1)) / BigInt(k));
  return out;
}

/** Σ C(n,k) × m(k) for a table in hundredths, compared against 0.99 × 2^n × 100. */
function withinTarget(n: number, table: number[]): boolean {
  const c = binomials(n);
  let sum = 0n;
  for (let k = 0; k <= n; k++) sum += c[k]! * BigInt(table[k]!);
  return sum * 100n <= TARGET_NUM * (1n << BigInt(n)) * 100n;
}

function build(n: number, risk: PlinkoRisk): number[] {
  const g = GROWTH[risk];
  const w = Array.from({ length: n + 1 }, (_, k) => g ** Math.abs(2 * k - n));
  const at = (s: number) => w.map((x) => Math.floor(s * x));
  let lo = 0;
  let hi = 1_000_000;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (withinTarget(n, at(mid))) lo = mid;
    else hi = mid;
  }
  const table = at(lo);
  // Fill pass: flooring loses up to a few tenths of a percent, so add 0.01x to mirrored slot pairs,
  // most likely slots first, while the total stays ≤ 99%. Leaves a gap below the edge slots' probability.
  const order = Array.from({ length: Math.floor(n / 2) + 1 }, (_, d) => d); // distance from centre
  for (const d of order) {
    const slots = n % 2 === 0 && d === 0 ? [n / 2] : [Math.floor(n / 2) - d + (n % 2 === 0 ? 0 : 0), Math.ceil(n / 2) + d].filter((k, i, a) => k >= 0 && k <= n && a.indexOf(k) === i);
    for (;;) {
      const trial = [...table];
      for (const k of slots) trial[k]! += 1;
      if (!withinTarget(n, trial)) break;
      for (const k of slots) table[k]! += 1;
    }
  }
  return table;
}

/**
 * Regenerate a table from the formula. Uses floating point, so it is only run by
 * scripts/gen-plinko-tables.ts and the tests; games read the committed constants below.
 */
export function generatePlinkoTable(rows: number, risk: PlinkoRisk): number[] {
  return build(rows, risk);
}

/** Payout table in hundredths for (rows, risk). Slot 0 and slot n are the edges. */
export function plinkoTable(rows: number, risk: PlinkoRisk): number[] {
  const t = PLINKO_TABLES[`${rows}:${risk}`];
  if (!t) throw new BetValidationError(`no plinko table for ${rows} rows, ${risk} risk`);
  return t;
}

export function parsePlinkoParams(raw: unknown): PlinkoParams {
  const r = (raw ?? {}) as Record<string, unknown>;
  const rows = intParam(r.rows, "rows", PLINKO_MIN_ROWS, PLINKO_MAX_ROWS);
  if (!(RISKS as readonly unknown[]).includes(r.risk)) throw new BetValidationError("risk must be low, medium or high");
  return { rows, risk: r.risk as PlinkoRisk };
}

export function playPlinko(p: PlinkoParams, rng: RandomSource): { outcome: PlinkoOutcome; multiplierBps: bigint } {
  const path = Array.from({ length: p.rows }, () => uniformInt(rng, 2));
  const slot = path.reduce((a, b) => a + b, 0);
  return { outcome: { path, slot }, multiplierBps: BigInt(plinkoTable(p.rows, p.risk)[slot]!) * 100n };
}

export function plinkoMaxMultiplierBps(p: PlinkoParams): bigint {
  return BigInt(Math.max(...plinkoTable(p.rows, p.risk))) * 100n;
}

export function plinkoExactRtp(p: PlinkoParams): { num: bigint; den: bigint } {
  const c = binomials(p.rows);
  const t = plinkoTable(p.rows, p.risk);
  let num = 0n;
  for (let k = 0; k <= p.rows; k++) num += c[k]! * BigInt(t[k]!);
  return { num, den: (1n << BigInt(p.rows)) * 100n };
}
