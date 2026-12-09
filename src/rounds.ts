/**
 * Glue between the pure game logic and the chip ledger. Stake and payout are
 * separate ledger transactions keyed by round id, so a retried request never
 * double-charges or double-pays.
 */
import type { Pool } from "pg";
import { type DiceBet, type DiceResult, playDice, validateDiceBet } from "./games/dice.js";
import { type CrashBet, type CrashResult, generateCrashPoint, settleCrash } from "./games/crash.js";
import { type GameName, transfer, withTransaction } from "./ledger/index.js";
import type { RandomSource } from "./rng/index.js";

async function settleOneShot(
  pool: Pool,
  playerId: string,
  game: GameName,
  roundId: string,
  stake: number,
  payout: number,
  metadata: Record<string, unknown>,
): Promise<void> {
  await withTransaction(pool, async (c) => {
    await transfer(c, {
      kind: "stake", game, roundRef: roundId, from: { player: playerId }, to: { system: "table" },
      amount: stake, idempotencyKey: `stake:${game}:${roundId}`, metadata,
    });
    if (payout > 0) {
      await transfer(c, {
        kind: "payout", game, roundRef: roundId, from: { system: "table" }, to: { player: playerId },
        amount: payout, idempotencyKey: `payout:${game}:${roundId}`, metadata,
      });
    }
  });
}

export async function playDiceRound(pool: Pool, rng: RandomSource, playerId: string, roundId: string, bet: DiceBet): Promise<DiceResult> {
  validateDiceBet(bet);
  const result = playDice(bet, rng);
  await settleOneShot(pool, playerId, "dice", roundId, bet.stake, result.payout, { bet, roll: result.roll });
  return result;
}

/** Crash with a fixed auto cash-out target (or null to ride it out and lose). */
export async function playCrashRound(pool: Pool, rng: RandomSource, playerId: string, roundId: string, bet: CrashBet): Promise<CrashResult> {
  const result = settleCrash(bet, generateCrashPoint(rng));
  await settleOneShot(pool, playerId, "crash", roundId, bet.stake, result.payout, { bet, crashPoint: result.crashPoint });
  return result;
}
