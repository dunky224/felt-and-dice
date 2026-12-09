/**
 * Mines: a per-player game on the player's own seed pair. Starting a game takes the next nonce
 * and the stake; the board is fixed from that moment (positions = HMAC shuffle). Seed rotation
 * is refused while a game is live, because rotating would reveal the board.
 *
 * Max profit is enforced as a stopping rule: a reveal that could lift the payout past the cap is
 * refused (cash out instead). That keeps the RTP exactly 1 − edge for every strategy.
 */
import type { Database, Db } from "../db/index.js";
import { FairStream } from "../fairness/index.js";
import { BetValidationError, payoutFor } from "../games/originals/common.js";
import { maxSafePicks, minePositions, minesMultiplierBps, parseMinesParams, parseTile } from "../games/originals/mines.js";
import { isCurrency, type Currency } from "../money/units.js";
import { BetError, DEFAULT_LIMITS, type BetLimits, type BetService } from "./service.js";
import { newBetId, postStake, postWin, recordBet } from "./settle.js";

interface GameRow {
  id: string;
  player_ref: string;
  request_id: string;
  currency: Currency;
  amount: string;
  mines: number;
  seed_pair_id: string;
  nonce: string;
  picks: number[];
  status: "live" | "cashed" | "busted";
  bet_tx_id: string;
  server_seed: string;
  client_seed: string;
}

export interface MinesView {
  id: string;
  currency: Currency;
  amount: string;
  mines: number;
  picks: number[];
  status: "live" | "cashed" | "busted";
  /** Current cash-out multiplier (bps) and payout. */
  multiplierBps: string;
  payout: string;
  /** Multiplier after one more safe pick, or null if the board is cleared or the cap blocks it. */
  nextMultiplierBps: string | null;
  /** Only when the game is over. */
  minePositions: number[] | null;
}

const GAME_SELECT = `
  SELECT g.id, g.player_ref, g.request_id, g.currency, g.amount::text AS amount, g.mines, g.seed_pair_id::text AS seed_pair_id,
         g.nonce::text AS nonce, g.picks, g.status, g.bet_tx_id::text AS bet_tx_id, s.server_seed, s.client_seed
  FROM mines_games g JOIN seed_pairs s ON s.id = g.seed_pair_id`;

export class MinesService {
  constructor(private readonly db: Database, private readonly seeds: BetService, private readonly limits: BetLimits = DEFAULT_LIMITS) {}

  private positions(g: GameRow): number[] {
    return minePositions(g.mines, new FairStream({ serverSeed: g.server_seed, clientSeed: g.client_seed, nonce: Number(g.nonce) }));
  }

  private withinCap(g: Pick<GameRow, "amount" | "currency" | "mines">, picks: number): boolean {
    const amount = BigInt(g.amount);
    return payoutFor(amount, minesMultiplierBps(g.mines, picks)) - amount <= this.limits.maxProfit[g.currency];
  }

  private view(g: GameRow): MinesView {
    const k = g.picks.length;
    const busted = g.status === "busted";
    const mult = busted ? 0n : minesMultiplierBps(g.mines, Math.min(k, maxSafePicks(g.mines)));
    const canPickMore = g.status === "live" && k < maxSafePicks(g.mines) && this.withinCap(g, k + 1);
    return {
      id: g.id, currency: g.currency, amount: g.amount, mines: g.mines, picks: g.picks, status: g.status,
      multiplierBps: mult.toString(),
      payout: (busted || k === 0 ? (busted ? 0n : BigInt(g.amount)) : payoutFor(BigInt(g.amount), mult)).toString(),
      nextMultiplierBps: canPickMore ? minesMultiplierBps(g.mines, k + 1).toString() : null,
      minePositions: g.status === "live" ? null : this.positions(g),
    };
  }

  private async lockLive(tx: Db, playerRef: string): Promise<GameRow> {
    const g = (await tx.query<GameRow>(`${GAME_SELECT} WHERE g.player_ref = $1 AND g.status = 'live' FOR UPDATE OF g`, [playerRef])).rows[0];
    if (!g) throw new BetError("bad_request", "You have no mines game in progress.");
    return g;
  }

  async start(playerRef: string, input: { currency: string; amount: bigint; params: unknown; requestId: string }): Promise<MinesView> {
    const { currency, amount, requestId } = input;
    if (!isCurrency(currency)) throw new BetError("bad_request", `unknown currency ${String(currency)}`);
    if (typeof amount !== "bigint" || amount <= 0n) throw new BetError("bad_request", "amount must be a positive integer of minor units");
    if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(requestId)) throw new BetError("bad_request", "requestId must be 1-64 url-safe characters");
    let mines: number;
    try {
      mines = parseMinesParams(input.params).mines;
    } catch (e) {
      if (e instanceof BetValidationError) throw new BetError("bad_request", e.message);
      throw e;
    }
    if (amount < this.limits.minStake[currency]) throw new BetError("limit", `minimum stake is ${this.limits.minStake[currency]} minor units`);
    if (!this.withinCap({ amount: amount.toString(), currency, mines }, 1)) throw new BetError("limit", "Stake too large: even one safe pick would exceed the maximum profit per bet.");

    try {
      return await this.db.transaction(async (tx) => {
        const prior = (await tx.query<GameRow>(`${GAME_SELECT} WHERE g.player_ref = $1 AND g.request_id = $2`, [playerRef, requestId])).rows[0];
        if (prior) return this.view(prior);
        const seed = await this.seeds.lockActive(tx, playerRef);
        const live = await tx.query("SELECT 1 FROM mines_games WHERE player_ref = $1 AND status = 'live'", [playerRef]);
        if (live.rows.length) throw new BetError("bad_request", "Finish your current mines game first.");
        const nonce = Number(seed.next_nonce);
        await tx.query("UPDATE seed_pairs SET next_nonce = next_nonce + 1 WHERE id = $1", [seed.id]);
        const id = newBetId();
        const betTx = await postStake(tx, playerRef, currency, id, amount, "mines");
        await tx.query(
          `INSERT INTO mines_games (id, player_ref, request_id, currency, amount, mines, seed_pair_id, nonce, bet_tx_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [id, playerRef, requestId, currency, amount.toString(), mines, seed.id, nonce, betTx.toString()],
        );
        return this.view((await tx.query<GameRow>(`${GAME_SELECT} WHERE g.id = $1`, [id])).rows[0]!);
      });
    } catch (e) {
      if (e instanceof Error && e.name === "InsufficientFundsError") throw new BetError("insufficient_funds", "Insufficient balance.");
      throw e;
    }
  }

  async reveal(playerRef: string, rawTile: unknown): Promise<MinesView> {
    let tile: number;
    try {
      tile = parseTile(rawTile);
    } catch (e) {
      throw new BetError("bad_request", (e as Error).message);
    }
    return this.db.transaction(async (tx) => {
      const g = await this.lockLive(tx, playerRef);
      if (g.picks.includes(tile)) throw new BetError("bad_request", "That tile is already revealed.");
      const k = g.picks.length;
      if (!this.withinCap(g, k + 1)) throw new BetError("limit", "Another pick could exceed the maximum profit per bet. Cash out.");
      const picks = [...g.picks, tile];
      if (this.positions(g).includes(tile)) {
        await tx.query("UPDATE mines_games SET picks = $2, status = 'busted' WHERE id = $1", [g.id, JSON.stringify(picks)]);
        await this.record(tx, { ...g, picks, status: "busted" }, 0n, null);
        return this.view({ ...g, picks, status: "busted" });
      }
      if (picks.length === maxSafePicks(g.mines)) return this.finish(tx, { ...g, picks });
      await tx.query("UPDATE mines_games SET picks = $2 WHERE id = $1", [g.id, JSON.stringify(picks)]);
      return this.view({ ...g, picks });
    });
  }

  async cashOut(playerRef: string): Promise<MinesView> {
    return this.db.transaction(async (tx) => {
      const g = await this.lockLive(tx, playerRef);
      if (g.picks.length === 0) throw new BetError("bad_request", "Reveal at least one tile before cashing out.");
      return this.finish(tx, g);
    });
  }

  private async finish(tx: Db, g: GameRow): Promise<MinesView> {
    const mult = minesMultiplierBps(g.mines, g.picks.length);
    const payout = payoutFor(BigInt(g.amount), mult);
    const winTx = await postWin(tx, g.player_ref, g.currency, g.id, payout, "mines");
    await tx.query("UPDATE mines_games SET picks = $2, status = 'cashed' WHERE id = $1", [g.id, JSON.stringify(g.picks)]);
    await this.record(tx, { ...g, status: "cashed" }, payout, winTx, mult);
    return this.view({ ...g, status: "cashed" });
  }

  private async record(tx: Db, g: GameRow, payout: bigint, winTx: bigint | null, mult = 0n): Promise<void> {
    await recordBet(tx, {
      id: g.id, playerRef: g.player_ref, requestId: g.request_id, game: "mines", currency: g.currency, amount: BigInt(g.amount), payout,
      multiplierBps: mult, params: { mines: g.mines },
      outcome: { picks: g.picks, minePositions: this.positions(g), busted: g.status === "busted" },
      source: { seedPairId: g.seed_pair_id, nonce: Number(g.nonce) }, betTxId: BigInt(g.bet_tx_id), winTxId: winTx,
    });
  }

  async current(playerRef: string): Promise<MinesView | null> {
    const g = (await this.db.query<GameRow>(`${GAME_SELECT} WHERE g.player_ref = $1 AND g.status = 'live'`, [playerRef])).rows[0];
    return g ? this.view(g) : null;
  }
}
