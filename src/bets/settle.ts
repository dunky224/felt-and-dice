/** Ledger and record-keeping steps shared by every game. All run inside the caller's transaction. */
import { randomBytes } from "node:crypto";
import type { Db } from "../db/index.js";
import { houseShardFor, post } from "../money/ledger.js";
import type { Currency } from "../money/units.js";

export const newBetId = (): string => randomBytes(10).toString("hex");

export async function postStake(tx: Db, playerRef: string, currency: Currency, betId: string, amount: bigint, game: string): Promise<bigint> {
  const r = await post(tx, {
    kind: "bet", currency, idempotencyKey: `bet:${betId}`, ref: `bet:${betId}`,
    legs: [{ account: { player: playerRef }, amount: -amount }, { account: { system: "house", shard: houseShardFor(playerRef) }, amount }],
    metadata: { game },
  });
  return r.transactionId;
}

export async function postWin(tx: Db, playerRef: string, currency: Currency, betId: string, payout: bigint, game: string): Promise<bigint | null> {
  if (payout <= 0n) return null;
  const r = await post(tx, {
    kind: "win", currency, idempotencyKey: `win:${betId}`, ref: `bet:${betId}`,
    legs: [{ account: { system: "house", shard: houseShardFor(playerRef) }, amount: -payout }, { account: { player: playerRef }, amount: payout }],
    metadata: { game },
  });
  return r.transactionId;
}

export interface BetRecord {
  id: string;
  playerRef: string;
  requestId: string;
  game: "dice" | "limbo" | "crash" | "plinko" | "mines";
  currency: Currency;
  amount: bigint;
  payout: bigint;
  multiplierBps: bigint;
  params: Record<string, unknown>;
  outcome: Record<string, unknown>;
  source: { seedPairId: string; nonce: number } | { crashRoundId: string };
  betTxId: bigint;
  winTxId: bigint | null;
}

export async function recordBet(tx: Db, b: BetRecord): Promise<void> {
  const seed = "seedPairId" in b.source ? b.source : null;
  const crash = "crashRoundId" in b.source ? b.source : null;
  await tx.query(
    `INSERT INTO bets (id, player_ref, client_request_id, game, currency, amount, payout, multiplier_bps, params, outcome,
                       seed_pair_id, nonce, crash_round_id, bet_tx_id, win_tx_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      b.id, b.playerRef, b.requestId, b.game, b.currency, b.amount.toString(), b.payout.toString(), b.multiplierBps.toString(),
      JSON.stringify(b.params), JSON.stringify(b.outcome), seed?.seedPairId ?? null, seed?.nonce ?? null, crash?.crashRoundId ?? null,
      b.betTxId.toString(), b.winTxId?.toString() ?? null,
    ],
  );
}
