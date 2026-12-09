/**
 * Crash engine: one shared round at a time, outcomes from the active hash chain.
 *
 * State machine (all transitions under a row lock on the open round, so any number of
 * server instances can call tick() safely):
 *   betting  → running   at betting_ends_ms (started_ms = betting_ends_ms)
 *   running  → crashed   at crash_ms = started_ms + msToReach(crashPoint)
 *   crashed  → next round's betting phase opens COOLDOWN_MS later
 * Every operation first advances the state machine to "now", so a late tick can never let a
 * cash-out through after the crash.
 */
import type { Database, Db } from "../db/index.js";
import { buildChain } from "../fairness/index.js";
import { CRASH_MIN_CASHOUT, crashPointFor, crashWins, msToReach, multiplierAt, parseAutoCashout } from "../games/originals/crash.js";
import { BetValidationError } from "../games/originals/common.js";
import { isCurrency, type Currency } from "../money/units.js";
import { BetError, DEFAULT_LIMITS, capHundredths, type BetLimits } from "./service.js";
import { newBetId, postStake, postWin, recordBet } from "./settle.js";

export const BETTING_MS = 6_000;
export const COOLDOWN_MS = 3_000;

interface RoundRow {
  id: string;
  chain_id: string;
  round_index: number;
  status: "betting" | "running" | "crashed";
  betting_ends_ms: string;
  started_ms: string | null;
  crash_ms: string | null;
  crash_point: number | null;
  crashed_ms: string | null;
}

interface CrashBetRow {
  id: string;
  player_ref: string;
  request_id: string;
  currency: Currency;
  amount: string;
  requested_auto: number | null;
  auto_cashout: number;
  cashed_out_at: number | null;
  status: "live" | "won" | "lost";
  bet_tx_id: string;
  win_tx_id: string | null;
}

export interface CrashPublicState {
  serverMs: number;
  round: null | {
    id: string;
    index: number;
    phase: "betting" | "running" | "crashed";
    bettingEndsMs: number;
    startedMs: number | null;
    /** Only once crashed. */
    crashPoint: number | null;
    crashedMs: number | null;
  };
  chain: null | { terminalHash: string; salt: string | null; saltSource: string | null };
  bets: { id: string; currency: string; amount: string; cashedOutAt: number | null; status: string }[];
  history: { roundIndex: number; crashPoint: number }[];
}

export interface PlayerCrashBet {
  id: string;
  roundId: string;
  currency: Currency;
  amount: string;
  autoCashout: number;
  cashedOutAt: number | null;
  status: "live" | "won" | "lost";
  payout: string;
}

const ROUND_COLS = `id::text AS id, chain_id::text AS chain_id, round_index, status, betting_ends_ms::text AS betting_ends_ms,
  started_ms::text AS started_ms, crash_ms::text AS crash_ms, crash_point, crashed_ms::text AS crashed_ms`;
const BET_COLS = `id, player_ref, request_id, currency, amount::text AS amount, requested_auto, auto_cashout, cashed_out_at, status,
  bet_tx_id::text AS bet_tx_id, win_tx_id::text AS win_tx_id`;

const num = (s: string | null): number | null => (s === null ? null : Number(s));

export class CrashEngine {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = () => Date.now(),
    private readonly limits: BetLimits = DEFAULT_LIMITS,
    private readonly log: (event: string, data: Record<string, unknown>) => void = (e, d) => console.log(JSON.stringify({ event: e, ...d })),
  ) {}

  // ---- chain management -------------------------------------------------------------------

  /** Generate and store a new chain. Publish the returned terminal hash before activating it. */
  async createChain(length: number): Promise<{ chainId: string; terminalHash: string }> {
    const seeds = buildChain(length);
    return this.db.transaction(async (tx) => {
      const c = await tx.query<{ id: string }>(
        "INSERT INTO crash_chains (terminal_hash, length) VALUES ($1, $2) RETURNING id::text AS id",
        [seeds[0], length],
      );
      const chainId = c.rows[0]!.id;
      for (let start = 1; start <= length; start += 1000) {
        const end = Math.min(length, start + 999);
        const values: string[] = [];
        const params: unknown[] = [chainId];
        for (let i = start; i <= end; i++) {
          params.push(i, seeds[i]);
          values.push(`($1, $${params.length - 1}, $${params.length})`);
        }
        await tx.query(`INSERT INTO crash_chain_seeds (chain_id, idx, seed) VALUES ${values.join(", ")}`, params);
      }
      return { chainId, terminalHash: seeds[0]! };
    });
  }

  /** Activate a committed chain with its public salt (e.g. the hash of a pre-announced Bitcoin block). */
  async activateChain(chainId: string, salt: string, saltSource: string): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(salt)) throw new Error("salt must be 64 lowercase hex characters (a block hash)");
    await this.db.transaction(async (tx) => {
      const open = await tx.query("SELECT 1 FROM crash_rounds WHERE status <> 'crashed'");
      if (open.rows.length) throw new Error("finish the open round before switching chains");
      await tx.query("UPDATE crash_chains SET status = 'exhausted' WHERE status = 'active'");
      const r = await tx.query<{ id: string }>(
        "UPDATE crash_chains SET status = 'active', salt = $2, salt_source = $3, activated_at = now() WHERE id = $1 AND status = 'committed' RETURNING id::text AS id",
        [chainId, salt, saltSource],
      );
      if (!r.rows.length) throw new Error(`chain ${chainId} is not a committed chain`);
    });
  }

  // ---- state machine ----------------------------------------------------------------------

  private async lockOpen(tx: Db): Promise<RoundRow | null> {
    return (await tx.query<RoundRow>(`SELECT ${ROUND_COLS} FROM crash_rounds WHERE status <> 'crashed' FOR UPDATE`)).rows[0] ?? null;
  }

  private async roundSeed(tx: Db, r: RoundRow): Promise<{ seed: string; salt: string }> {
    const q = await tx.query<{ seed: string; salt: string }>(
      "SELECT s.seed, c.salt FROM crash_chain_seeds s JOIN crash_chains c ON c.id = s.chain_id WHERE s.chain_id = $1 AND s.idx = $2",
      [r.chain_id, r.round_index],
    );
    return q.rows[0]!;
  }

  /** Advance to `now` inside `tx`, returning the open round (or the one just crashed) after the step. */
  private async advance(tx: Db, now: number): Promise<RoundRow | null> {
    let r = await this.lockOpen(tx);
    for (let guard = 0; guard < 4; guard++) {
      if (!r) {
        const opened = await this.openNext(tx, now);
        if (!opened) return null;
        r = opened;
        continue;
      }
      if (r.status === "betting") {
        if (now < Number(r.betting_ends_ms)) return r;
        const { seed, salt } = await this.roundSeed(tx, r);
        const crashPoint = crashPointFor(seed, salt);
        const started = Number(r.betting_ends_ms);
        const crashAt = started + msToReach(crashPoint);
        r = (await tx.query<RoundRow>(
          `UPDATE crash_rounds SET status = 'running', started_ms = $2, crash_ms = $3, crash_point = $4 WHERE id = $1 RETURNING ${ROUND_COLS}`,
          [r.id, started, crashAt, crashPoint],
        )).rows[0]!;
        continue;
      }
      if (r.status === "running") {
        const started = Number(r.started_ms);
        const crashAt = Number(r.crash_ms);
        const cp = r.crash_point!;
        // Auto cash-outs whose target the multiplier has reached, before the crash.
        const reached = now >= crashAt ? cp : multiplierAt(now - started);
        const autos = await tx.query<CrashBetRow>(
          `SELECT ${BET_COLS} FROM crash_bets WHERE round_id = $1 AND status = 'live' AND auto_cashout <= $2 AND auto_cashout <= $3 FOR UPDATE`,
          [r.id, reached, cp],
        );
        for (const b of autos.rows) await this.settleWin(tx, r, b, b.auto_cashout);
        if (now < crashAt) return r;
        await this.crash(tx, r, now);
        return { ...r, status: "crashed" };
      }
      return r;
    }
    return r;
  }

  private async openNext(tx: Db, now: number): Promise<RoundRow | null> {
    const chain = (await tx.query<{ id: string; length: number }>("SELECT id::text AS id, length FROM crash_chains WHERE status = 'active'")).rows[0];
    if (!chain) return null;
    const last = (await tx.query<{ round_index: number; crashed_ms: string | null }>(
      "SELECT round_index, crashed_ms::text AS crashed_ms FROM crash_rounds WHERE chain_id = $1 ORDER BY round_index DESC LIMIT 1",
      [chain.id],
    )).rows[0];
    const index = (last?.round_index ?? 0) + 1;
    if (index > chain.length) {
      await tx.query("UPDATE crash_chains SET status = 'exhausted' WHERE id = $1", [chain.id]);
      this.log("crash_chain_exhausted", { chainId: chain.id });
      return null;
    }
    const opensAt = last?.crashed_ms ? Math.max(now, Number(last.crashed_ms) + COOLDOWN_MS) : now;
    if (now < opensAt) return null;
    return (await tx.query<RoundRow>(
      `INSERT INTO crash_rounds (chain_id, round_index, status, betting_ends_ms) VALUES ($1, $2, 'betting', $3) RETURNING ${ROUND_COLS}`,
      [chain.id, index, opensAt + BETTING_MS],
    )).rows[0]!;
  }

  private async settleWin(tx: Db, r: RoundRow, b: CrashBetRow, at: number): Promise<bigint> {
    const amount = BigInt(b.amount);
    const payout = (amount * BigInt(at)) / 100n;
    const winTx = await postWin(tx, b.player_ref, b.currency, b.id, payout, "crash");
    await tx.query("UPDATE crash_bets SET status = 'won', cashed_out_at = $2, win_tx_id = $3 WHERE id = $1", [b.id, at, winTx!.toString()]);
    await recordBet(tx, {
      id: b.id, playerRef: b.player_ref, requestId: b.request_id, game: "crash", currency: b.currency, amount, payout,
      multiplierBps: BigInt(at) * 100n, params: { autoCashout: b.requested_auto }, outcome: { crashPoint: r.crash_point!, cashedOutAt: at },
      source: { crashRoundId: r.id }, betTxId: BigInt(b.bet_tx_id), winTxId: winTx,
    });
    return payout;
  }

  private async crash(tx: Db, r: RoundRow, now: number): Promise<void> {
    const losers = await tx.query<CrashBetRow>(`SELECT ${BET_COLS} FROM crash_bets WHERE round_id = $1 AND status = 'live' FOR UPDATE`, [r.id]);
    for (const b of losers.rows) {
      await tx.query("UPDATE crash_bets SET status = 'lost' WHERE id = $1", [b.id]);
      await recordBet(tx, {
        id: b.id, playerRef: b.player_ref, requestId: b.request_id, game: "crash", currency: b.currency, amount: BigInt(b.amount), payout: 0n,
        multiplierBps: 0n, params: { autoCashout: b.requested_auto }, outcome: { crashPoint: r.crash_point!, cashedOutAt: null },
        source: { crashRoundId: r.id }, betTxId: BigInt(b.bet_tx_id), winTxId: null,
      });
    }
    await tx.query("UPDATE crash_rounds SET status = 'crashed', crashed_ms = $2 WHERE id = $1", [r.id, Math.max(now, Number(r.crash_ms))]);
  }

  /** Advance the shared round. Call on an interval (e.g. every 100 ms); safe to call from many instances. */
  async tick(): Promise<void> {
    await this.db.transaction((tx) => this.advance(tx, this.now()).then(() => undefined));
  }

  // ---- player actions ---------------------------------------------------------------------

  async placeBet(playerRef: string, input: { currency: string; amount: bigint; autoCashout?: unknown; requestId: string }): Promise<PlayerCrashBet> {
    const { currency, amount, requestId } = input;
    if (!isCurrency(currency)) throw new BetError("bad_request", `unknown currency ${String(currency)}`);
    if (typeof amount !== "bigint" || amount <= 0n) throw new BetError("bad_request", "amount must be a positive integer of minor units");
    if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(requestId)) throw new BetError("bad_request", "requestId must be 1-64 url-safe characters");
    let requested: number | null;
    try {
      requested = parseAutoCashout(input.autoCashout);
    } catch (e) {
      if (e instanceof BetValidationError) throw new BetError("bad_request", e.message);
      throw e;
    }
    if (amount < this.limits.minStake[currency]) throw new BetError("limit", `minimum stake is ${this.limits.minStake[currency]} minor units`);
    const cap = capHundredths(amount, this.limits.maxProfit[currency]);
    if (cap < CRASH_MIN_CASHOUT) throw new BetError("limit", "stake too large for the maximum profit per bet");
    const auto = Math.min(requested ?? cap, cap);

    try {
      return await this.db.transaction(async (tx) => {
        const prior = (await tx.query<CrashBetRow & { round_id: string }>(`SELECT ${BET_COLS}, round_id::text AS round_id FROM crash_bets WHERE player_ref = $1 AND request_id = $2`, [playerRef, requestId])).rows[0];
        if (prior) return this.toPlayer(prior, prior.round_id);
        const r = await this.advance(tx, this.now());
        if (!r || r.status !== "betting") throw new BetError("bad_request", "Betting is closed for this round. Wait for the next one.");
        const dup = await tx.query("SELECT 1 FROM crash_bets WHERE round_id = $1 AND player_ref = $2", [r.id, playerRef]);
        if (dup.rows.length) throw new BetError("bad_request", "You already have a bet in this round.");
        const id = newBetId();
        const betTx = await postStake(tx, playerRef, currency, id, amount, "crash");
        const row = (await tx.query<CrashBetRow>(
          `INSERT INTO crash_bets (id, round_id, player_ref, request_id, currency, amount, requested_auto, auto_cashout, bet_tx_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${BET_COLS}`,
          [id, r.id, playerRef, requestId, currency, amount.toString(), requested, auto, betTx.toString()],
        )).rows[0]!;
        return this.toPlayer(row, r.id);
      });
    } catch (e) {
      if (e instanceof Error && e.name === "InsufficientFundsError") throw new BetError("insufficient_funds", "Insufficient balance.");
      throw e;
    }
  }

  /** Manual cash-out at the server's current multiplier. */
  async cashOut(playerRef: string): Promise<PlayerCrashBet> {
    return this.db.transaction(async (tx) => {
      const now = this.now();
      const r = await this.advance(tx, now);
      const roundId = r?.id;
      const bet = roundId
        ? (await tx.query<CrashBetRow>(`SELECT ${BET_COLS} FROM crash_bets WHERE round_id = $1 AND player_ref = $2 FOR UPDATE`, [roundId, playerRef])).rows[0]
        : undefined;
      if (!r || !bet) throw new BetError("bad_request", "You have no bet in the current round.");
      if (bet.status !== "live") return this.toPlayer(bet, r.id); // already settled (auto cash-out or crash)
      if (r.status !== "running") throw new BetError("bad_request", "The round hasn't started yet.");
      const m = multiplierAt(now - Number(r.started_ms));
      if (m < CRASH_MIN_CASHOUT) throw new BetError("bad_request", "Cash-out opens at 1.01×.");
      const at = Math.min(m, bet.auto_cashout);
      if (!crashWins(at, r.crash_point!)) throw new BetError("bad_request", "Too late: the round crashed.");
      await this.settleWin(tx, r, bet, at);
      const fresh = (await tx.query<CrashBetRow>(`SELECT ${BET_COLS} FROM crash_bets WHERE id = $1`, [bet.id])).rows[0]!;
      return this.toPlayer(fresh, r.id);
    });
  }

  private toPlayer(b: CrashBetRow, roundId: string): PlayerCrashBet {
    const payout = b.status === "won" && b.cashed_out_at ? (BigInt(b.amount) * BigInt(b.cashed_out_at)) / 100n : 0n;
    return { id: b.id, roundId, currency: b.currency, amount: b.amount, autoCashout: b.auto_cashout, cashedOutAt: b.cashed_out_at, status: b.status, payout: payout.toString() };
  }

  /** Public state for every viewer: never includes the crash point or seed of a live round. */
  async publicState(): Promise<CrashPublicState> {
    const serverMs = this.now();
    await this.tick();
    const r = (await this.db.query<RoundRow>(`SELECT ${ROUND_COLS} FROM crash_rounds ORDER BY crash_rounds.id DESC LIMIT 1`)).rows[0] ?? null;
    const chain = (await this.db.query<{ terminal_hash: string; salt: string | null; salt_source: string | null }>(
      "SELECT terminal_hash, salt, salt_source FROM crash_chains WHERE status = 'active' OR id = $1 ORDER BY (status = 'active') DESC LIMIT 1",
      [r?.chain_id ?? null],
    )).rows[0] ?? null;
    const bets = r
      ? (await this.db.query<CrashBetRow>(`SELECT ${BET_COLS} FROM crash_bets WHERE round_id = $1 ORDER BY created_at, id`, [r.id])).rows
      : [];
    const history = (await this.db.query<{ round_index: number; crash_point: number }>(
      "SELECT round_index, crash_point FROM crash_rounds WHERE status = 'crashed' ORDER BY id DESC LIMIT 20",
    )).rows;
    const crashed = r?.status === "crashed";
    return {
      serverMs,
      round: r && {
        id: r.id, index: r.round_index, phase: r.status, bettingEndsMs: Number(r.betting_ends_ms),
        startedMs: num(r.started_ms), crashPoint: crashed ? r.crash_point : null, crashedMs: num(r.crashed_ms),
      },
      chain: chain && { terminalHash: chain.terminal_hash, salt: chain.salt, saltSource: chain.salt_source },
      bets: bets.map((b) => ({ id: b.id, currency: b.currency, amount: b.amount, cashedOutAt: b.cashed_out_at, status: b.status })),
      history: history.map((h) => ({ roundIndex: h.round_index, crashPoint: h.crash_point })),
    };
  }

  async myBet(playerRef: string): Promise<PlayerCrashBet | null> {
    const b = (await this.db.query<CrashBetRow & { round_id: string }>(
      `SELECT ${BET_COLS}, round_id::text AS round_id FROM crash_bets WHERE player_ref = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [playerRef],
    )).rows[0];
    return b ? this.toPlayer(b, b.round_id) : null;
  }

  /** Run tick() on an interval. Returns a stop function. */
  run(intervalMs = 100): () => void {
    let busy = false;
    const t = setInterval(() => {
      if (busy) return;
      busy = true;
      this.tick().catch((e) => this.log("crash_tick_failed", { error: String(e) })).finally(() => { busy = false; });
    }, intervalMs);
    return () => clearInterval(t);
  }
}
