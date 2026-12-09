/**
 * Double-entry money ledger.
 *
 * `post()` writes one transaction: a set of legs in one currency that sum to
 * zero, under a unique idempotency key. The database enforces the rest
 * (append-only, zero-sum at commit, currency match, no negative player
 * balance, balance_after computed under a row lock). This module adds typed
 * accounts, replay detection and the audit.
 *
 * Nothing here imports game, fairness or wallet code.
 */
import type { Database, Db } from "../db/index.js";
import { assertCurrency, toMinor, type Currency } from "./units.js";

export type TransactionKind =
  | "deposit" | "deposit_reversal" | "bet" | "win" | "bet_refund"
  | "withdrawal_reserve" | "withdrawal_send" | "withdrawal_release" | "withdrawal_fee" | "network_fee"
  | "bonus_grant" | "bonus_convert" | "bonus_forfeit" | "rakeback" | "referral"
  | "house_funding" | "cold_sweep" | "house_adjustment";

export type SystemKind = "house" | "external" | "fees" | "pending_withdrawal" | "bonus_pool";

export const HOUSE_SHARDS = 16;

export type AccountRef =
  | { player: string }
  | { playerBonus: string }
  | { system: SystemKind; shard?: number };

export interface Leg {
  account: AccountRef;
  /** Signed minor units: negative debits the account, positive credits it. */
  amount: bigint;
}

export interface PostInput {
  kind: TransactionKind;
  currency: Currency;
  idempotencyKey: string;
  legs: Leg[];
  /** Free-form reference (bet id, deposit id, withdrawal id) for lookups. */
  ref?: string;
  metadata?: Record<string, unknown>;
}

export interface PostResult {
  transactionId: bigint;
  /** False when the key was already used: nothing new was written. */
  created: boolean;
}

export class InsufficientFundsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InsufficientFundsError";
  }
}

/** The same idempotency key was replayed with a different payload. Never silently accepted. */
export class IdempotencyConflictError extends Error {
  constructor(public readonly key: string, detail: string) {
    super(`idempotency key ${key} reused with a different payload: ${detail}`);
    this.name = "IdempotencyConflictError";
  }
}

/** Two-leg helper: move `amount` from one account to another. */
export function move(from: AccountRef, to: AccountRef, amount: bigint): Leg[] {
  return [
    { account: from, amount: -amount },
    { account: to, amount },
  ];
}

/** Deterministic house shard for a player, so one player's bets always hit the same shard. */
export function houseShardFor(playerRef: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < playerRef.length; i++) {
    h ^= playerRef.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % HOUSE_SHARDS;
}

function validate(input: PostInput): void {
  assertCurrency(input.currency);
  if (input.idempotencyKey.length === 0 || input.idempotencyKey.length > 200) throw new RangeError("idempotencyKey must be 1-200 chars");
  if (input.legs.length < 2) throw new RangeError("a transaction needs at least two legs");
  let sum = 0n;
  const seen = new Set<string>();
  for (const leg of input.legs) {
    if (typeof leg.amount !== "bigint") throw new TypeError("leg amounts must be bigint minor units");
    if (leg.amount === 0n) throw new RangeError("zero-amount legs are not allowed");
    const k = refKey(leg.account);
    if (seen.has(k)) throw new RangeError(`account ${k} appears twice in one transaction`);
    seen.add(k);
    sum += leg.amount;
  }
  if (sum !== 0n) throw new RangeError(`legs sum to ${sum}, must be 0`);
}

function refKey(a: AccountRef): string {
  if ("player" in a) return `player:${a.player}`;
  if ("playerBonus" in a) return `player_bonus:${a.playerBonus}`;
  return `${a.system}:${a.shard ?? 0}`;
}

function refParts(a: AccountRef): { kind: string; owner: string | null; shard: number } {
  if ("player" in a) return { kind: "player", owner: a.player, shard: 0 };
  if ("playerBonus" in a) return { kind: "player_bonus", owner: a.playerBonus, shard: 0 };
  const shard = a.shard ?? 0;
  if (!Number.isInteger(shard) || shard < 0 || (a.system === "house" ? shard >= HOUSE_SHARDS : shard !== 0)) {
    throw new RangeError(`invalid shard ${shard} for ${a.system}`);
  }
  return { kind: a.system, owner: null, shard };
}

async function resolveAccount(db: Db, currency: Currency, a: AccountRef): Promise<bigint> {
  const { kind, owner, shard } = refParts(a);
  if (owner !== null) {
    await db.query(
      `INSERT INTO money_accounts (kind, currency, owner_ref) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [kind, currency, owner],
    );
  }
  const r = await db.query<{ id: string }>(
    `SELECT id::text AS id FROM money_accounts
     WHERE kind = $1 AND currency = $2 AND owner_ref IS NOT DISTINCT FROM $3 AND shard = $4`,
    [kind, currency, owner, shard],
  );
  const row = r.rows[0];
  if (!row) throw new Error(`missing money account ${kind}/${currency}/${owner ?? "-"}/${shard}`);
  return BigInt(row.id);
}

function canonicalLegs(rows: { account_id: bigint; amount: bigint }[]): string {
  return [...rows].sort((a, b) => (a.account_id < b.account_id ? -1 : 1)).map((r) => `${r.account_id}:${r.amount}`).join(",");
}

/**
 * Post a transaction inside an open database transaction. Use `postNow` to
 * open one. Replaying the same key with the same payload returns the original
 * transaction with `created: false`; a different payload throws.
 */
export async function post(db: Db, input: PostInput): Promise<PostResult> {
  validate(input);

  const resolved: { account_id: bigint; amount: bigint }[] = [];
  for (const leg of input.legs) {
    resolved.push({ account_id: await resolveAccount(db, input.currency, leg.account), amount: leg.amount });
  }

  const ins = await db.query<{ id: string }>(
    `INSERT INTO money_transactions (kind, currency, idempotency_key, ref, metadata)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id::text AS id`,
    [input.kind, input.currency, input.idempotencyKey, input.ref ?? null, JSON.stringify(input.metadata ?? {})],
  );
  const created = ins.rows[0];
  if (!created) return replay(db, input, resolved);

  const txId = BigInt(created.id);
  // Insert in account-id order: the trigger locks each account, so a global order prevents deadlocks.
  const ordered = [...resolved].sort((a, b) => (a.account_id < b.account_id ? -1 : a.account_id > b.account_id ? 1 : 0));
  try {
    for (const leg of ordered) {
      await db.query(
        `INSERT INTO money_entries (transaction_id, account_id, amount, balance_after) VALUES ($1, $2, $3, 0)`,
        [txId.toString(), leg.account_id.toString(), leg.amount.toString()],
      );
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/insufficient funds/.test(msg)) throw new InsufficientFundsError(msg);
    throw e;
  }
  return { transactionId: txId, created: true };
}

async function replay(db: Db, input: PostInput, resolved: { account_id: bigint; amount: bigint }[]): Promise<PostResult> {
  const t = await db.query<{ id: string; kind: string; currency: string }>(
    `SELECT id::text AS id, kind, currency FROM money_transactions WHERE idempotency_key = $1`,
    [input.idempotencyKey],
  );
  const row = t.rows[0];
  if (!row) throw new Error(`idempotency key ${input.idempotencyKey} vanished`);
  if (row.kind !== input.kind || row.currency !== input.currency) {
    throw new IdempotencyConflictError(input.idempotencyKey, `stored ${row.kind}/${row.currency}, got ${input.kind}/${input.currency}`);
  }
  const e = await db.query<{ account_id: string; amount: string }>(
    `SELECT account_id::text AS account_id, amount::text AS amount FROM money_entries WHERE transaction_id = $1`,
    [row.id],
  );
  const stored = canonicalLegs(e.rows.map((r) => ({ account_id: BigInt(r.account_id), amount: BigInt(r.amount) })));
  const given = canonicalLegs(resolved);
  if (stored !== given) throw new IdempotencyConflictError(input.idempotencyKey, `stored legs ${stored}, got ${given}`);
  return { transactionId: BigInt(row.id), created: false };
}

export interface AuditReport {
  ok: boolean;
  problems: string[];
}

export class MoneyLedger {
  constructor(private readonly db: Database) {}

  /** Post in its own database transaction. */
  postNow(input: PostInput): Promise<PostResult> {
    return this.db.transaction((tx) => post(tx, input));
  }

  /** Balance = balance_after of the account's newest entry (0 if none). */
  async balance(account: AccountRef, currency: Currency): Promise<bigint> {
    const { kind, owner, shard } = refParts(account);
    const r = await this.db.query<{ b: string | null }>(
      `SELECT (SELECT e.balance_after FROM money_entries e WHERE e.account_id = a.id ORDER BY e.id DESC LIMIT 1)::text AS b
       FROM money_accounts a
       WHERE a.kind = $1 AND a.currency = $2 AND a.owner_ref IS NOT DISTINCT FROM $3 AND a.shard = $4`,
      [kind, currency, owner, shard],
    );
    const b = r.rows[0]?.b;
    return b == null ? 0n : toMinor(b);
  }

  /** Sum of all house shards for a currency. */
  async houseBalance(currency: Currency): Promise<bigint> {
    const r = await this.db.query<{ s: string }>(
      `SELECT coalesce(sum(latest.balance_after), 0)::text AS s FROM money_accounts a
       CROSS JOIN LATERAL (SELECT balance_after FROM money_entries e WHERE e.account_id = a.id ORDER BY e.id DESC LIMIT 1) latest
       WHERE a.kind = 'house' AND a.currency = $1`,
      [currency],
    );
    return toMinor(r.rows[0]?.s ?? "0");
  }

  /**
   * Full audit from first principles. Empty problem list means:
   * every transaction has ≥2 entries summing to zero in its own currency;
   * every balance_after equals the running sum of that account's entries;
   * no player account is negative at any point; each currency nets to zero.
   */
  async audit(): Promise<AuditReport> {
    const problems: string[] = [];
    const q = <R>(sql: string) => this.db.query<R>(sql);

    for (const r of (await q<{ id: string; s: string; n: string }>(
      `SELECT t.id::text AS id, coalesce(sum(e.amount), 0)::text AS s, count(e.id)::text AS n
       FROM money_transactions t LEFT JOIN money_entries e ON e.transaction_id = t.id
       GROUP BY t.id HAVING coalesce(sum(e.amount), 0) <> 0 OR count(e.id) < 2`,
    )).rows) problems.push(`transaction ${r.id} unbalanced: sum ${r.s}, ${r.n} entries`);

    for (const r of (await q<{ id: string }>(
      `SELECT e.id::text AS id FROM money_entries e
       JOIN money_transactions t ON t.id = e.transaction_id JOIN money_accounts a ON a.id = e.account_id
       WHERE a.currency <> t.currency`,
    )).rows) problems.push(`entry ${r.id} crosses currencies`);

    for (const r of (await q<{ id: string; account_id: string }>(
      `SELECT id::text AS id, account_id::text AS account_id FROM (
         SELECT id, account_id, balance_after, sum(amount) OVER (PARTITION BY account_id ORDER BY id) AS running
         FROM money_entries) x
       WHERE balance_after <> running`,
    )).rows) problems.push(`entry ${r.id} on account ${r.account_id} has a wrong balance_after`);

    for (const r of (await q<{ id: string }>(
      `SELECT e.id::text AS id FROM money_entries e JOIN money_accounts a ON a.id = e.account_id
       WHERE a.kind IN ('player', 'player_bonus') AND e.balance_after < 0`,
    )).rows) problems.push(`player entry ${r.id} left a negative balance`);

    for (const r of (await q<{ currency: string; s: string }>(
      `SELECT a.currency, sum(e.amount)::text AS s FROM money_entries e JOIN money_accounts a ON a.id = e.account_id
       GROUP BY a.currency HAVING sum(e.amount) <> 0`,
    )).rows) problems.push(`currency ${r.currency} nets to ${r.s}, expected 0`);

    return { ok: problems.length === 0, problems };
  }
}
