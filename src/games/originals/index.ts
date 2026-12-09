/** Registry of the original games: parse params, play against a fair stream. */
import type { RandomSource } from "../../fairness/index.js";
import { BetValidationError } from "./common.js";
import { parseDiceParams, playDice } from "./dice.js";
import { parseLimboParams, playLimbo } from "./limbo.js";
import { parsePlinkoParams, playPlinko } from "./plinko.js";

export const INSTANT_GAMES = ["dice", "limbo", "plinko"] as const;
export type InstantGame = (typeof INSTANT_GAMES)[number];

export interface InstantResult {
  params: Record<string, unknown>;
  outcome: Record<string, unknown>;
  multiplierBps: bigint;
}

export function isInstantGame(g: unknown): g is InstantGame {
  return typeof g === "string" && (INSTANT_GAMES as readonly string[]).includes(g);
}

export function parseParams(game: InstantGame, raw: unknown): Record<string, unknown> {
  switch (game) {
    case "dice": return { ...parseDiceParams(raw) };
    case "limbo": return { ...parseLimboParams(raw) };
    case "plinko": return { ...parsePlinkoParams(raw) };
  }
}

/** Resolve one bet. The same function runs on the server and in the verifier. */
export function playInstant(game: InstantGame, rawParams: unknown, rng: RandomSource): InstantResult {
  switch (game) {
    case "dice": {
      const params = parseDiceParams(rawParams);
      const r = playDice(params, rng);
      return { params: { ...params }, outcome: { ...r.outcome }, multiplierBps: r.multiplierBps };
    }
    case "limbo": {
      const params = parseLimboParams(rawParams);
      const r = playLimbo(params, rng);
      return { params: { ...params }, outcome: { ...r.outcome }, multiplierBps: r.multiplierBps };
    }
    case "plinko": {
      const params = parsePlinkoParams(rawParams);
      const r = playPlinko(params, rng);
      return { params: { ...params }, outcome: { ...r.outcome }, multiplierBps: r.multiplierBps };
    }
    default:
      throw new BetValidationError(`unknown game ${String(game)}`);
  }
}

export { BetValidationError, payoutFor, BPS } from "./common.js";
