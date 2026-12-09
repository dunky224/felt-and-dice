/**
 * RTP simulation for the originals, driven by the real fair stream (one HMAC chain per run,
 * nonce = round index), exactly as live bets are resolved.
 */
import { FairStream, createServerSeed } from "../fairness/index.js";
import { playInstant, type InstantGame } from "../games/originals/index.js";

export interface SimResult {
  rounds: number;
  rtp: number;
  /** Standard error of the RTP estimate (per-round multiplier std-dev / √N). */
  stdError: number;
  winRate: number;
}

export function simulateInstant(game: InstantGame, params: Record<string, unknown>, rounds: number, serverSeed = createServerSeed(), clientSeed = "rtp-sim"): SimResult {
  let sum = 0;
  let sumSq = 0;
  let wins = 0;
  for (let nonce = 0; nonce < rounds; nonce++) {
    const m = Number(playInstant(game, params, new FairStream({ serverSeed, clientSeed, nonce })).multiplierBps) / 10_000;
    sum += m;
    sumSq += m * m;
    if (m > 0) wins++;
  }
  const mean = sum / rounds;
  const variance = Math.max(0, sumSq / rounds - mean * mean);
  return { rounds, rtp: mean, stdError: Math.sqrt(variance / rounds), winRate: wins / rounds };
}
