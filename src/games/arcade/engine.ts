/**
 * Arcade engine: four instant-play mechanics that every neon game is built on.
 *
 * Each game is a finite table of equally likely (or weighted) outcomes with a multiplier in basis
 * points (1x = 10_000), so exact return-to-player is a rational number we can compute and publish.
 * Multipliers are scaled from a relative "shape" and rounded DOWN, so the real RTP is never above
 * the stated target. Chips are play money; nothing here touches balances (the server service does).
 */
import { randomInt, shuffle, type RandomSource } from "../../rng/index.js";

export const BPS = 10_000;
export const ORBIT_SPACE = 1_000_000;
export const ORBIT_MIN_BPS = 10_200; // 1.02x
export const ORBIT_MAX_BPS = 1_000_000; // 100x

export type Mechanic = "wheel" | "reels" | "tiles" | "orbit";

export interface Theme {
  /** Two neon hues (0-360) for the game's gradient and glow. */
  hue: number;
  hue2: number;
  /** Decorative glyph shown on the lobby tile. */
  glyph: string;
}

interface Base { id: string; name: string; blurb: string; theme: Theme; rtpBps: number }
export interface WheelDef extends Base { mechanic: "wheel"; shape: number[] }
export interface ReelSymbol { glyph: string; weight: number; value: number }
export interface ReelsDef extends Base { mechanic: "reels"; symbols: ReelSymbol[]; pairValue: number }
export interface TilesDef extends Base { mechanic: "tiles"; shape: number[]; cols: number }
export interface OrbitDef extends Base { mechanic: "orbit" }
export type GameDef = WheelDef | ReelsDef | TilesDef | OrbitDef;

export class ArcadeError extends RangeError {
  constructor(message: string) { super(message); this.name = "ArcadeError"; }
}

/** Public, JSON-safe description of a game: everything the UI needs, including its published odds. */
export interface GameInfo {
  id: string; name: string; blurb: string; mechanic: Mechanic; theme: Theme; rtpBps: number
  /** Exact RTP as a fraction (for orbit games, the ceiling that every target stays at or under). */
  exactRtp: { num: number; den: number }
  /** wheel/tiles: multiplier (bps) per slot. */
  slots?: number[]
  cols?: number
  /** reels: symbols with weights, and what a triple / a pair pays (bps). */
  reels?: { glyph: string; weight: number; tripleBps: number }[]
  pairBps?: number
  /** orbit: allowed target range (bps) and the win-chance space. */
  orbit?: { minBps: number; maxBps: number; space: number }
}

export interface ArcadeResult { params: Record<string, unknown>; outcome: Record<string, unknown>; multiplierBps: number }

/** floor(shape_i * rtp * n / sum) in bps, so the mean of the table is <= rtp. */
function scaleShape(shape: number[], rtpBps: number): number[] {
  const sum = shape.reduce((a, b) => a + b, 0);
  if (sum <= 0 || shape.some((v) => !Number.isInteger(v) || v < 0)) throw new ArcadeError("shape must be non-negative integers with a positive sum");
  return shape.map((v) => Math.floor((v * rtpBps * shape.length) / sum));
}

interface ReelTable { tripleBps: number[]; pairBps: number; totalWeight: number }
function reelTable(d: ReelsDef): ReelTable {
  const total = d.symbols.reduce((a, s) => a + s.weight, 0);
  // Enumerate every (a,b,c) combo with its weight and unit value to find the mean unit value.
  let num = 0, den = 0;
  const each = (f: (a: number, b: number, c: number, w: number) => void) => {
    for (let a = 0; a < d.symbols.length; a++) for (let b = 0; b < d.symbols.length; b++) for (let c = 0; c < d.symbols.length; c++) {
      f(a, b, c, d.symbols[a]!.weight * d.symbols[b]!.weight * d.symbols[c]!.weight);
    }
  };
  const unit = (a: number, b: number, c: number) => (a === b && b === c ? d.symbols[a]!.value : a === b || b === c || a === c ? d.pairValue : 0);
  each((a, b, c, w) => { num += w * unit(a, b, c); den += w; });
  if (num <= 0) throw new ArcadeError("reels table pays nothing");
  const scale = (v: number) => Math.floor((v * d.rtpBps * den) / num);
  return { tripleBps: d.symbols.map((s) => scale(s.value)), pairBps: scale(d.pairValue), totalWeight: total };
}

const tableCache = new Map<string, number[] | ReelTable>();
function cached<T extends number[] | ReelTable>(d: GameDef, make: () => T): T {
  let t = tableCache.get(d.id) as T | undefined;
  if (!t) { t = make(); tableCache.set(d.id, t); }
  return t;
}

export function info(d: GameDef): GameInfo {
  const base = { id: d.id, name: d.name, blurb: d.blurb, mechanic: d.mechanic, theme: d.theme, rtpBps: d.rtpBps };
  switch (d.mechanic) {
    case "wheel": case "tiles": {
      const slots = cached(d, () => scaleShape(d.shape, d.rtpBps));
      return { ...base, exactRtp: { num: slots.reduce((a, b) => a + b, 0), den: slots.length * BPS }, slots, ...(d.mechanic === "tiles" ? { cols: d.cols } : {}) };
    }
    case "reels": {
      const t = cached(d, () => reelTable(d));
      let num = 0, den = 0;
      for (let a = 0; a < d.symbols.length; a++) for (let b = 0; b < d.symbols.length; b++) for (let c = 0; c < d.symbols.length; c++) {
        const w = d.symbols[a]!.weight * d.symbols[b]!.weight * d.symbols[c]!.weight;
        num += w * (a === b && b === c ? t.tripleBps[a]! : a === b || b === c || a === c ? t.pairBps : 0);
        den += w;
      }
      return { ...base, exactRtp: { num, den: den * BPS }, reels: d.symbols.map((s, i) => ({ glyph: s.glyph, weight: s.weight, tripleBps: t.tripleBps[i]! })), pairBps: t.pairBps };
    }
    case "orbit":
      // RTP at any target t is floor(space*rtp/t)*t/(space*BPS) <= rtp, so the target RTP is the published ceiling.
      return { ...base, exactRtp: { num: d.rtpBps, den: BPS }, orbit: { minBps: ORBIT_MIN_BPS, maxBps: ORBIT_MAX_BPS, space: ORBIT_SPACE } };
  }
}

/** Win chance numerator (out of ORBIT_SPACE) for an orbit target. Rounds down, so RTP never exceeds the target. */
export function orbitWinOutcomes(rtpBps: number, targetBps: number): number {
  return Math.floor((ORBIT_SPACE * rtpBps) / targetBps);
}

export function parseParams(d: GameDef, raw: unknown): Record<string, unknown> {
  const o = (raw ?? {}) as Record<string, unknown>;
  const int = (v: unknown, name: string, min: number, max: number) => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new ArcadeError(`${name} must be a whole number from ${min} to ${max}`);
    return v;
  };
  switch (d.mechanic) {
    case "tiles": return { pick: int(o.pick, "pick", 0, d.shape.length - 1) };
    case "orbit": return { targetBps: int(o.targetBps, "targetBps", ORBIT_MIN_BPS, ORBIT_MAX_BPS) };
    default: return {};
  }
}

/** Resolve one round. Pure given the random source. */
export function play(d: GameDef, rawParams: unknown, rng: RandomSource): ArcadeResult {
  const params = parseParams(d, rawParams);
  switch (d.mechanic) {
    case "wheel": {
      const slots = cached(d, () => scaleShape(d.shape, d.rtpBps));
      const segment = randomInt(rng, slots.length);
      return { params, outcome: { segment }, multiplierBps: slots[segment]! };
    }
    case "tiles": {
      const slots = cached(d, () => scaleShape(d.shape, d.rtpBps));
      const board = shuffle(rng, [...slots]);
      const pick = params.pick as number;
      return { params, outcome: { board, pick }, multiplierBps: board[pick]! };
    }
    case "reels": {
      const t = cached(d, () => reelTable(d));
      const spin = [0, 1, 2].map(() => {
        let r = randomInt(rng, t.totalWeight);
        for (let i = 0; i < d.symbols.length; i++) { r -= d.symbols[i]!.weight; if (r < 0) return i; }
        return d.symbols.length - 1;
      });
      const [a, b, c] = spin as [number, number, number];
      const m = a === b && b === c ? t.tripleBps[a]! : a === b || b === c || a === c ? t.pairBps : 0;
      return { params, outcome: { reels: spin }, multiplierBps: m };
    }
    case "orbit": {
      const targetBps = params.targetBps as number;
      const winOutcomes = orbitWinOutcomes(d.rtpBps, targetBps);
      const roll = randomInt(rng, ORBIT_SPACE);
      const win = roll < winOutcomes;
      return { params, outcome: { roll, winOutcomes, win }, multiplierBps: win ? targetBps : 0 };
    }
  }
}
