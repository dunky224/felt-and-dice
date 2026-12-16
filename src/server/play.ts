/**
 * Authoritative game service. Every random draw, stake and payout happens
 * here; clients only send intents (bet, hit, cash out) and receive views.
 */
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { InsufficientChipsError, transfer, withTransaction } from "../ledger/index.js";
import { CryptoRandom, type RandomSource } from "../rng/index.js";
import { diceMultiplierBps, formatRoll, playDice, validateDiceBet, winningOutcomes, type DiceBet } from "../games/dice.js";
import {
  CRASH_GROWTH_PER_MS, CRASH_MAX_CASHOUT, cashoutFromElapsedMs, generateCrashPoint, multiplierAtMs,
} from "../games/crash.js";
import {
  applyAction, dealRound, publicView, totalPayout, totalStaked, type BlackjackAction, type BlackjackPublicView, type BlackjackRound,
} from "../games/blackjack.js";
import { assertChipAmount } from "../games/chips.js";
import { ArcadeError, getGame, playArcade } from "../games/arcade/index.js";

export class PlayError extends Error {
  constructor(public readonly code: "bad_request" | "insufficient_chips" | "round_in_progress" | "no_round", message: string) {
    super(message);
  }
}

export interface ArcadeView { game: string; outcome: Record<string, unknown>; multiplierBps: number; win: boolean; stake: number; payout: number; balance: number }

export interface DiceView { roll: number; rollText: string; win: boolean; multiplierBps: number; stake: number; payout: number; balance: number }

export interface CrashView {
  roundId: string;
  status: "live" | "crashed" | "cashed_out";
  stake: number;
  startedAtMs: number;
  serverNowMs: number;
  growthPerMs: number;
  /** Revealed only once the round is over. In hundredths. */
  crashPoint: number | null;
  cashedOutAt: number | null;
  payout: number | null;
  balance: number;
}

export interface BlackjackView extends BlackjackPublicView { roundId: string; balance: number; stake: number }

interface CrashState { stake: number; crashPoint: number; startedAtMs: number; cashedOutAt: number | null; payout: number | null }
type GameName = "blackjack" | "crash" | "dice" | "arcade";

export class PlayService {
  constructor(
    private readonly pool: Pool,
    private readonly rng: RandomSource = new CryptoRandom(),
    private readonly nowMs: () => number = Date.now,
  ) {}

  private async balance(c: Pick<PoolClient, "query">, accountId: string): Promise<number> {
    const r = await c.query(
      "SELECT b.balance FROM ledger_balances b JOIN ledger_accounts a ON a.id = b.account_id WHERE a.owner_ref = $1",
      [accountId],
    );
    return r.rowCount ? Number(r.rows[0].balance) : 0;
  }

  private async debit(c: PoolClient, accountId: string, game: GameName, roundId: string, amount: number, key: string) {
    try {
      await transfer(c, { kind: "stake", game, roundRef: roundId, from: { player: accountId }, to: { system: "table" }, amount, idempotencyKey: key });
    } catch (e) {
      if (e instanceof InsufficientChipsError) throw new PlayError("insufficient_chips", "You don't have enough chips for that bet.");
      throw e;
    }
  }

  private async credit(c: PoolClient, accountId: string, game: GameName, roundId: string, amount: number, key: string) {
    if (amount > 0) await transfer(c, { kind: "payout", game, roundRef: roundId, from: { system: "table" }, to: { player: accountId }, amount, idempotencyKey: key });
  }

  private stake(n: unknown): number {
    if (typeof n !== "number") throw new PlayError("bad_request", "Bet must be a whole number of chips.");
    try { assertChipAmount(n, "bet"); } catch { throw new PlayError("bad_request", "Bet must be a whole number of chips, at least 1."); }
    return n;
  }

  // ---- Dice -------------------------------------------------------------

  async rollDice(accountId: string, bet: { stake: unknown; target: unknown; direction: unknown }): Promise<DiceView> {
    const b = { stake: this.stake(bet.stake), target: bet.target as number, direction: bet.direction as DiceBet["direction"] };
    try { validateDiceBet(b); } catch (e) { throw new PlayError("bad_request", (e as Error).message); }
    const roundId = randomUUID();
    return withTransaction(this.pool, async (c) => {
      await this.debit(c, accountId, "dice", roundId, b.stake, `stake:dice:${roundId}`);
      const r = playDice(b, this.rng);
      await this.credit(c, accountId, "dice", roundId, r.payout, `payout:dice:${roundId}`);
      return { roll: r.roll, rollText: formatRoll(r.roll), win: r.win, multiplierBps: r.multiplierBps, stake: b.stake, payout: r.payout, balance: await this.balance(c, accountId) };
    });
  }

  /** Odds for the UI, from the same functions the server settles with. */
  diceQuote(target: number, direction: "under" | "over") {
    const w = winningOutcomes({ target, direction });
    return { winOutcomes: w, multiplierBps: diceMultiplierBps({ target, direction }) };
  }

  // ---- Arcade (wheels, slots, tile boards, target chases) ---------------

  async playArcade(accountId: string, bet: { game: unknown; stake: unknown; params?: unknown }): Promise<ArcadeView> {
    const def = getGame(bet.game);
    if (!def) throw new PlayError("bad_request", "Unknown game.");
    const stake = this.stake(bet.stake);
    const roundId = randomUUID();
    let r: ReturnType<typeof playArcade>;
    try { r = playArcade(def.id, bet.params, this.rng); } catch (e) {
      if (e instanceof ArcadeError) throw new PlayError("bad_request", e.message);
      throw e;
    }
    const payout = Math.floor((stake * r.multiplierBps) / 10_000);
    return withTransaction(this.pool, async (c) => {
      const meta = { arcade: def.id };
      await transfer(c, { kind: "stake", game: "arcade", roundRef: roundId, from: { player: accountId }, to: { system: "table" }, amount: stake, idempotencyKey: `stake:arcade:${roundId}`, metadata: meta })
        .catch((e) => { if (e instanceof InsufficientChipsError) throw new PlayError("insufficient_chips", "You don't have enough chips for that bet."); throw e; });
      if (payout > 0) await transfer(c, { kind: "payout", game: "arcade", roundRef: roundId, from: { system: "table" }, to: { player: accountId }, amount: payout, idempotencyKey: `payout:arcade:${roundId}`, metadata: meta });
      return { game: def.id, outcome: r.outcome, multiplierBps: r.multiplierBps, win: payout > stake, stake, payout, balance: await this.balance(c, accountId) };
    });
  }

  // ---- Crash ------------------------------------------------------------

  async startCrash(accountId: string, stakeIn: unknown): Promise<CrashView> {
    const stake = this.stake(stakeIn);
    const roundId = randomUUID();
    return withTransaction(this.pool, async (c) => {
      await this.settleStaleCrash(c, accountId);
      const state: CrashState = { stake, crashPoint: generateCrashPoint(this.rng), startedAtMs: this.nowMs(), cashedOutAt: null, payout: null };
      try {
        await c.query("INSERT INTO game_rounds (id, account_id, game, status, state) VALUES ($1,$2,'crash','live',$3)", [roundId, accountId, JSON.stringify(state)]);
      } catch (e: any) {
        if (e.code === "23505") throw new PlayError("round_in_progress", "A crash round is already running.");
        throw e;
      }
      await this.debit(c, accountId, "crash", roundId, stake, `stake:crash:${roundId}`);
      return this.crashView(c, accountId, roundId, "live", state);
    });
  }

  /** Current state of the player's latest crash round; settles it as a loss if the multiplier already passed the crash point. */
  async crashState(accountId: string): Promise<CrashView | null> {
    return withTransaction(this.pool, async (c) => {
      await this.settleStaleCrash(c, accountId);
      const r = await c.query("SELECT id, status, state FROM game_rounds WHERE account_id = $1 AND game = 'crash' ORDER BY created_at DESC LIMIT 1", [accountId]);
      if (!r.rowCount) return null;
      return this.crashView(c, accountId, r.rows[0].id, r.rows[0].status, r.rows[0].state);
    });
  }

  async cashOutCrash(accountId: string): Promise<CrashView> {
    return withTransaction(this.pool, async (c) => {
      const r = await c.query("SELECT id, state FROM game_rounds WHERE account_id = $1 AND game = 'crash' AND status = 'live' FOR UPDATE", [accountId]);
      if (!r.rowCount) throw new PlayError("no_round", "No crash round is running.");
      const roundId: string = r.rows[0].id;
      const state: CrashState = r.rows[0].state;
      const elapsed = this.nowMs() - state.startedAtMs;
      const m = cashoutFromElapsedMs(elapsed, state.crashPoint);
      // Too early to cash out (below 1.01x) is a refused request, not a lost round.
      if (m === null && multiplierAtMs(elapsed) <= state.crashPoint) throw new PlayError("bad_request", "You can cash out from 1.01×.");
      if (m === null) {
        state.payout = 0;
      } else {
        state.cashedOutAt = Math.min(m, CRASH_MAX_CASHOUT);
        state.payout = Math.floor((state.stake * state.cashedOutAt) / 100);
        await this.credit(c, accountId, "crash", roundId, state.payout, `payout:crash:${roundId}`);
      }
      await c.query("UPDATE game_rounds SET status = 'settled', state = $2, settled_at = now() WHERE id = $1", [roundId, JSON.stringify(state)]);
      return this.crashView(c, accountId, roundId, "settled", state);
    });
  }

  private async settleStaleCrash(c: PoolClient, accountId: string): Promise<void> {
    const r = await c.query("SELECT id, state FROM game_rounds WHERE account_id = $1 AND game = 'crash' AND status = 'live' FOR UPDATE", [accountId]);
    if (!r.rowCount) return;
    const state: CrashState = r.rows[0].state;
    if (multiplierAtMs(this.nowMs() - state.startedAtMs) > state.crashPoint) {
      state.payout = 0;
      await c.query("UPDATE game_rounds SET status = 'settled', state = $2, settled_at = now() WHERE id = $1", [r.rows[0].id, JSON.stringify(state)]);
    }
  }

  private async crashView(c: PoolClient, accountId: string, roundId: string, status: "live" | "settled", s: CrashState): Promise<CrashView> {
    const over = status === "settled";
    return {
      roundId,
      status: !over ? "live" : s.cashedOutAt !== null ? "cashed_out" : "crashed",
      stake: s.stake,
      startedAtMs: s.startedAtMs,
      serverNowMs: this.nowMs(),
      growthPerMs: CRASH_GROWTH_PER_MS,
      crashPoint: over ? s.crashPoint : null,
      cashedOutAt: s.cashedOutAt,
      payout: s.payout,
      balance: await this.balance(c, accountId),
    };
  }

  // ---- Blackjack --------------------------------------------------------

  async dealBlackjack(accountId: string, stakeIn: unknown): Promise<BlackjackView> {
    const stake = this.stake(stakeIn);
    const roundId = randomUUID();
    return withTransaction(this.pool, async (c) => {
      // A hand that settles on the deal never takes the unique-live slot, so check explicitly.
      const live = await c.query("SELECT 1 FROM game_rounds WHERE account_id = $1 AND game = 'blackjack' AND status = 'live' FOR UPDATE", [accountId]);
      if (live.rowCount) throw new PlayError("round_in_progress", "Finish your current hand first.");
      const round = dealRound(stake, this.rng);
      try {
        await c.query("INSERT INTO game_rounds (id, account_id, game, status, state) VALUES ($1,$2,'blackjack',$3,$4)", [roundId, accountId, round.phase === "settled" ? "settled" : "live", JSON.stringify(round)]);
      } catch (e: any) {
        if (e.code === "23505") throw new PlayError("round_in_progress", "Finish your current hand first.");
        throw e;
      }
      await this.debit(c, accountId, "blackjack", roundId, stake, `stake:blackjack:${roundId}`);
      if (round.phase === "settled") await this.settleBlackjack(c, accountId, roundId, round);
      return this.blackjackView(c, accountId, roundId, round);
    });
  }

  async blackjackState(accountId: string): Promise<BlackjackView | null> {
    return withTransaction(this.pool, async (c) => {
      const r = await c.query("SELECT id, state FROM game_rounds WHERE account_id = $1 AND game = 'blackjack' ORDER BY created_at DESC LIMIT 1", [accountId]);
      return r.rowCount ? this.blackjackView(c, accountId, r.rows[0].id, r.rows[0].state) : null;
    });
  }

  async blackjackAction(accountId: string, action: unknown): Promise<BlackjackView> {
    if (action !== "hit" && action !== "stand" && action !== "double" && action !== "split") throw new PlayError("bad_request", "Unknown action.");
    return withTransaction(this.pool, async (c) => {
      const r = await c.query("SELECT id, state FROM game_rounds WHERE account_id = $1 AND game = 'blackjack' AND status = 'live' FOR UPDATE", [accountId]);
      if (!r.rowCount) throw new PlayError("no_round", "No hand is in play.");
      const roundId: string = r.rows[0].id;
      const before: BlackjackRound = r.rows[0].state;
      let res;
      try { res = applyAction(before, action as BlackjackAction); } catch { throw new PlayError("bad_request", `You can't ${action} right now.`); }
      if (res.extraStake > 0) {
        await this.debit(c, accountId, "blackjack", roundId, res.extraStake, `stake:blackjack:${roundId}:${before.next}`);
      }
      const round = res.round;
      await c.query("UPDATE game_rounds SET state = $2, status = $3 WHERE id = $1", [roundId, JSON.stringify(round), round.phase === "settled" ? "settled" : "live"]);
      if (round.phase === "settled") await this.settleBlackjack(c, accountId, roundId, round);
      return this.blackjackView(c, accountId, roundId, round);
    });
  }

  private async settleBlackjack(c: PoolClient, accountId: string, roundId: string, round: BlackjackRound) {
    await this.credit(c, accountId, "blackjack", roundId, totalPayout(round), `payout:blackjack:${roundId}`);
    await c.query("UPDATE game_rounds SET settled_at = now() WHERE id = $1", [roundId]);
  }

  private async blackjackView(c: PoolClient, accountId: string, roundId: string, round: BlackjackRound): Promise<BlackjackView> {
    return { ...publicView(round), roundId, stake: totalStaked(round), balance: await this.balance(c, accountId) };
  }
}
