/**
 * Mines. Published math:
 *   board: 25 tiles (0–24, row-major). Mines = the first m entries of a Fisher–Yates shuffle of
 *   0..24 driven by the bet's FairStream (shuffledIndices).
 *   multiplier after k safe picks = ⌊(10000 − edge) × C(25, k) / C(25 − m, k)⌋ bps.
 *   P(k safe picks) = C(25 − m, k) / C(25, k), so any stopping strategy returns 1 − edge.
 *   House edge by mine count: 1–4 → 1.0%, 5–12 → 2.0%, 13–24 → 3.0%.
 */
import { shuffledIndices, type RandomSource } from "../../fairness/index.js";
import { BetValidationError, intParam } from "./common.js";

export const TILES = 25;

export function edgeBps(mines: number): number {
  if (mines <= 4) return 100;
  if (mines <= 12) return 200;
  return 300;
}

export function parseMinesParams(raw: unknown): { mines: number } {
  const r = (raw ?? {}) as Record<string, unknown>;
  return { mines: intParam(r.mines, "mines", 1, 24) };
}

export function parseTile(v: unknown): number {
  return intParam(v, "tile", 0, TILES - 1);
}

function choose(n: number, k: number): bigint {
  if (k < 0 || k > n) return 0n;
  let r = 1n;
  for (let i = 0; i < k; i++) r = (r * BigInt(n - i)) / BigInt(i + 1);
  return r;
}

export function maxSafePicks(mines: number): number {
  return TILES - mines;
}

/** Multiplier in bps after `picks` safe reveals (0 picks → 1x, i.e. no cash-out allowed). */
export function minesMultiplierBps(mines: number, picks: number): bigint {
  if (picks < 0 || picks > maxSafePicks(mines)) throw new BetValidationError(`picks must be 0..${maxSafePicks(mines)}`);
  if (picks === 0) return 10_000n;
  return (BigInt(10_000 - edgeBps(mines)) * choose(TILES, picks)) / choose(TILES - mines, picks);
}

export function minePositions(mines: number, rng: RandomSource): number[] {
  return shuffledIndices(rng, TILES).slice(0, mines).sort((a, b) => a - b);
}

/** Exact RTP of cashing out after exactly `picks` safe reveals, as num/den. */
export function minesExactRtp(mines: number, picks: number): { num: bigint; den: bigint } {
  return { num: choose(TILES - mines, picks) * minesMultiplierBps(mines, picks), den: choose(TILES, picks) * 10_000n };
}

/**
 * Replay a finished game: returns whether it busted and the multiplier earned.
 * `picks` is the reveal order; the game ends at the first mine or at a cash-out.
 */
export function replayMines(mines: number, picks: number[], rng: RandomSource): { positions: number[]; busted: boolean; multiplierBps: bigint } {
  const positions = minePositions(mines, rng);
  const set = new Set(positions);
  const seen = new Set<number>();
  for (let i = 0; i < picks.length; i++) {
    const t = picks[i]!;
    if (seen.has(t)) throw new BetValidationError(`tile ${t} picked twice`);
    seen.add(t);
    if (set.has(t)) {
      if (i !== picks.length - 1) throw new BetValidationError("picks continue after a mine");
      return { positions, busted: true, multiplierBps: 0n };
    }
  }
  return { positions, busted: false, multiplierBps: minesMultiplierBps(mines, picks.length) };
}
