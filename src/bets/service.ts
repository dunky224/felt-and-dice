/**
 * Bet service: composes fairness + games + money for instant games (dice, limbo).
 *
 * One database transaction per bet:
 *   1. lock the player's active seed pair (serialises that player's bets)
 *   2. take the nonce, advance it
 *   3. resolve the outcome from HMAC(serverSeed, clientSeed:nonce:cursor)
 *   4. post the stake (player → house shard) and any win (house shard → player)
 *   5. record the bet
 * Any failure (e.g. insufficient funds) rolls everything back, nonce included.
 */
import type { Database, Db } from "../db/index.js";
import {
  FairStream, assertClientSeed, createClientSeed, createServerSeed, hashServerSeed,
} from "../fairness/index.js";
import { BetValidationError, isInstantGame, parseParams, payoutFor, playInstant, type InstantGame } from "../games/originals/index.js";
import { diceMultiplierBps, parseDiceParams } from "../games/originals/dice.js";
import { parsePlinkoParams, plinkoMaxMultiplierBps } from "../games/originals/plinko.js";
import { newBetId, postStake, postWin, recordBet } from "./settle.js";
import { isCurrency, type Currency } from "../money/units.js";
import type { PublicBet } from "../verify/index.js";

export interface BetLimits {
  minStake: Record<Currency, bigint>;
  /** Largest profit (payout − stake) a single bet may win. */
  maxProfit: Record<Currency, bigint>;
}

/** See RISKS.md (bet limits). Roughly $0.10 minimum and $2,000 max profit at launch prices. */
export const DEFAULT_LIMITS: BetLimits = {
  minStake: { BTC: 100n, LTC: 10_000n, XMR: 50_000_000n },
  maxProfit: { BTC: 2_000_000n, LTC: 2_000_000_000n, XMR: 10_000_000_000_000n },
};

export interface ActiveSeed {
  serverSeedHash: string;
  clientSeed: string;
  nextNonce: number;
}

export interface Rotation {
  revealed: { serverSeed: string; serverSeedHash: string; clientSeed: string; betsPlayed: number };
  next: ActiveSeed;
}

export interface PlaceBetInput {
  game: string;
  currency: string;
  amount: bigint;
  params: unknown;
  /** Client-generated id; retrying with the same id returns the original bet instead of betting twice. */
  requestId: string;
}

export class BetError extends Error {
  constructor(public readonly code: "bad_request" | "limit" | "insufficient_funds", message: string) {
    super(message);
    this.name = "BetError";
  }
}

export interface SeedRow {
  id: string;
  server_seed: string;
  server_seed_hash: string;
  client_seed: string;
  next_nonce: string;
}

export interface BetRow {
  id: string;
  game: string;
  currency: string;
  amount: string;
  payout: string;
  multiplier_bps: string;
  params: Record<string, unknown>;
  outcome: Record<string, unknown>;
  client_seed: string;
  nonce: string;
  server_seed_hash: string;
  server_seed: string;
  revealed_at: Date | string | number | null;
  chain_index: number | null;
  created_at: Date | string;
}

// Crash bets take their seeds from the round's place in the hash chain; the rest from the player's seed pair.
export const BET_SELECT = `
  SELECT b.id, b.game, b.currency, b.amount::text AS amount, b.payout::text AS payout, b.multiplier_bps::text AS multiplier_bps,
         b.params, b.outcome,
         coalesce(s.client_seed, ch.salt) AS client_seed,
         coalesce(b.nonce, 0)::text AS nonce,
         coalesce(s.server_seed_hash, ch.terminal_hash) AS server_seed_hash,
         coalesce(s.server_seed, cs.seed) AS server_seed,
         CASE WHEN b.crash_round_id IS NOT NULL THEN r.crashed_ms::text ELSE s.revealed_at::text END AS revealed_at,
         r.round_index AS chain_index, b.created_at
  FROM bets b
  LEFT JOIN seed_pairs s ON s.id = b.seed_pair_id
  LEFT JOIN crash_rounds r ON r.id = b.crash_round_id
  LEFT JOIN crash_chains ch ON ch.id = r.chain_id
  LEFT JOIN crash_chain_seeds cs ON cs.chain_id = r.chain_id AND cs.idx = r.round_index`;

export function toPublic(r: BetRow): PublicBet {
  return {
    id: r.id,
    game: r.game,
    currency: r.currency,
    amount: r.amount,
    payout: r.payout,
    multiplierBps: r.multiplier_bps,
    params: r.params,
    outcome: r.outcome,
    clientSeed: r.client_seed,
    nonce: Number(r.nonce),
    serverSeedHash: r.server_seed_hash,
    // The secret seed leaves the server only after the pair is rotated.
    serverSeed: r.revealed_at ? r.server_seed : null,
    chainIndex: r.chain_index === null ? null : Number(r.chain_index),
    createdAt: new Date(r.created_at).toISOString(),
  };
}

/** Highest multiplier a bet with these params can pay, for the max-profit check. */
export function maxMultiplierBps(game: InstantGame, params: Record<string, unknown>): bigint {
  switch (game) {
    case "dice": return diceMultiplierBps(parseDiceParams(params));
    case "limbo": return BigInt(params.target as number) * 100n;
    case "plinko": return plinkoMaxMultiplierBps(parsePlinkoParams(params));
  }
}

/** Largest multiplier (hundredths) whose profit stays within `maxProfit`. */
export function capHundredths(amount: bigint, maxProfit: bigint): number {
  const cap = ((amount + maxProfit) * 100n) / amount;
  return cap > 100_000_000n ? 100_000_000 : Number(cap);
}

export class BetService {
  constructor(private readonly db: Database, private readonly limits: BetLimits = DEFAULT_LIMITS) {}

  async lockActive(tx: Db, playerRef: string): Promise<SeedRow> {
    const sel = () => tx.query<SeedRow>(
      `SELECT id::text AS id, server_seed, server_seed_hash, client_seed, next_nonce::text AS next_nonce
       FROM seed_pairs WHERE player_ref = $1 AND revealed_at IS NULL FOR UPDATE`,
      [playerRef],
    );
    const found = (await sel()).rows[0];
    if (found) return found;
    const serverSeed = createServerSeed();
    await tx.query(
      `INSERT INTO seed_pairs (player_ref, server_seed, server_seed_hash, client_seed) VALUES ($1, $2, $3, $4)
       ON CONFLICT (player_ref) WHERE revealed_at IS NULL DO NOTHING`,
      [playerRef, serverSeed, hashServerSeed(serverSeed), createClientSeed()],
    );
    return (await sel()).rows[0]!;
  }

  async activeSeed(playerRef: string): Promise<ActiveSeed> {
    return this.db.transaction(async (tx) => {
      const s = await this.lockActive(tx, playerRef);
      return { serverSeedHash: s.server_seed_hash, clientSeed: s.client_seed, nextNonce: Number(s.next_nonce) };
    });
  }

  /** Reveal the active server seed and commit a new one. A new client seed is optional. */
  async rotate(playerRef: string, newClientSeed?: string): Promise<Rotation> {
    if (newClientSeed !== undefined) {
      try {
        assertClientSeed(newClientSeed);
      } catch (e) {
        throw new BetError("bad_request", (e as Error).message);
      }
    }
    return this.db.transaction(async (tx) => {
      const cur = await this.lockActive(tx, playerRef);
      const live = await tx.query("SELECT 1 FROM mines_games WHERE player_ref = $1 AND status = 'live'", [playerRef]);
      if (live.rows.length) throw new BetError("bad_request", "Finish your mines game before rotating seeds: rotating reveals the server seed.");
      await tx.query("UPDATE seed_pairs SET revealed_at = now() WHERE id = $1", [cur.id]);
      const serverSeed = createServerSeed();
      const next = { serverSeedHash: hashServerSeed(serverSeed), clientSeed: newClientSeed ?? createClientSeed(), nextNonce: 0 };
      await tx.query(
        "INSERT INTO seed_pairs (player_ref, server_seed, server_seed_hash, client_seed) VALUES ($1, $2, $3, $4)",
        [playerRef, serverSeed, next.serverSeedHash, next.clientSeed],
      );
      return {
        revealed: { serverSeed: cur.server_seed, serverSeedHash: cur.server_seed_hash, clientSeed: cur.client_seed, betsPlayed: Number(cur.next_nonce) },
        next,
      };
    });
  }

  async place(playerRef: string, input: PlaceBetInput): Promise<PublicBet> {
    const { game, currency, amount, requestId } = input;
    if (!isInstantGame(game)) throw new BetError("bad_request", `unknown game ${String(game)}`);
    if (!isCurrency(currency)) throw new BetError("bad_request", `unknown currency ${String(currency)}`);
    if (typeof amount !== "bigint" || amount <= 0n) throw new BetError("bad_request", "amount must be a positive integer of minor units");
    if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(requestId)) throw new BetError("bad_request", "requestId must be 1-64 url-safe characters");
    let params: Record<string, unknown>;
    try {
      params = parseParams(game, input.params);
    } catch (e) {
      if (e instanceof BetValidationError) throw new BetError("bad_request", e.message);
      throw e;
    }
    if (amount < this.limits.minStake[currency]) throw new BetError("limit", `minimum stake is ${this.limits.minStake[currency]} minor units`);
    const maxProfit = payoutFor(amount, maxMultiplierBps(game, params)) - amount;
    if (maxProfit > this.limits.maxProfit[currency]) {
      throw new BetError("limit", `this bet could win ${maxProfit}; the maximum profit per bet is ${this.limits.maxProfit[currency]} minor units`);
    }

    const prior = await this.byRequest(playerRef, requestId);
    if (prior) return prior;

    try {
      return await this.db.transaction(async (tx) => {
        const seed = await this.lockActive(tx, playerRef);
        // Re-check under the lock: a concurrent retry may have committed while we waited.
        const dup = (await tx.query<BetRow>(`${BET_SELECT} WHERE b.player_ref = $1 AND b.client_request_id = $2`, [playerRef, requestId])).rows[0];
        if (dup) return toPublic(dup);

        const nonce = Number(seed.next_nonce);
        await tx.query("UPDATE seed_pairs SET next_nonce = next_nonce + 1 WHERE id = $1", [seed.id]);
        const result = playInstant(game, params, new FairStream({ serverSeed: seed.server_seed, clientSeed: seed.client_seed, nonce }));
        const payout = payoutFor(amount, result.multiplierBps);
        const id = newBetId();
        const betTxId = await postStake(tx, playerRef, currency, id, amount, game);
        const winTxId = await postWin(tx, playerRef, currency, id, payout, game);
        await recordBet(tx, {
          id, playerRef, requestId, game, currency, amount, payout, multiplierBps: result.multiplierBps,
          params: result.params, outcome: result.outcome, source: { seedPairId: seed.id, nonce }, betTxId, winTxId,
        });
        return (await this.get(id, tx))!;
      });
    } catch (e) {
      if (e instanceof Error && e.name === "InsufficientFundsError") throw new BetError("insufficient_funds", "Insufficient balance.");
      throw e;
    }
  }

  private async byRequest(playerRef: string, requestId: string): Promise<PublicBet | null> {
    const r = await this.db.query<BetRow>(`${BET_SELECT} WHERE b.player_ref = $1 AND b.client_request_id = $2`, [playerRef, requestId]);
    return r.rows[0] ? toPublic(r.rows[0]) : null;
  }

  /** Public view of any bet by id. Anyone may fetch it (that's the point of the verifier). */
  async get(id: string, db: Db = this.db): Promise<PublicBet | null> {
    if (!/^[0-9a-f]{20}$/.test(id)) return null;
    const r = await db.query<BetRow>(`${BET_SELECT} WHERE b.id = $1`, [id]);
    return r.rows[0] ? toPublic(r.rows[0]) : null;
  }

  async history(playerRef: string, limit = 50): Promise<PublicBet[]> {
    const r = await this.db.query<BetRow>(`${BET_SELECT} WHERE b.player_ref = $1 ORDER BY b.created_at DESC, b.id LIMIT $2`, [playerRef, Math.min(Math.max(1, limit), 200)]);
    return r.rows.map(toPublic);
  }
}

