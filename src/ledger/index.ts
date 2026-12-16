/**
 * Auditable virtual chip ledger on PostgreSQL.
 *
 * - Double entry: every transaction moves chips between two accounts and its
 *   entries sum to zero. New chips only ever come from the system 'mint'
 *   account (sign-up grant, fixed daily top-up).
 * - Append-only: database triggers reject UPDATE/DELETE/TRUNCATE on entries.
 * - Idempotent: each transaction has a unique key, so a retried request
 *   cannot double-credit or double-debit.
 * - Player balances cannot go below zero.
 * - There is no transaction kind for cash-out, purchase or conversion.
 */
import type { Pool, PoolClient } from "pg";
import { assertChipAmount } from "../games/chips.js";

export type TransactionKind = "signup_grant" | "daily_topup" | "stake" | "payout" | "refund";
export type GameName = "blackjack" | "crash" | "dice" | "arcade";

export class InsufficientChipsError extends Error {
  constructor(public readonly balance: number, public readonly needed: number) {
    super(`insufficient chips: have ${balance}, need ${needed}`);
  }
}

export interface TransferInput {
  kind: TransactionKind;
  /** Account to debit, `{player}` or `{system}`. */
  from: AccountRef;
  to: AccountRef;
  amount: number;
  idempotencyKey: string;
  game?: GameName;
  roundRef?: string;
  metadata?: Record<string, unknown>;
}

export type AccountRef = { player: string } | { system: "mint" | "table" };

export interface LedgerEntryRow {
  entryId: number;
  transactionId: number;
  kind: TransactionKind;
  game: GameName | null;
  roundRef: string | null;
  amount: number;
  balanceAfter: number;
  createdAt: Date;
}

export interface TransferResult {
  transactionId: number;
  /** False when the idempotency key was already used and nothing new was written. */
  created: boolean;
}

type Queryable = Pick<PoolClient, "query">;

async function resolveAccount(q: Queryable, ref: AccountRef, create: boolean): Promise<number> {
  if ("system" in ref) {
    const r = await q.query("SELECT id FROM ledger_accounts WHERE name = $1", [ref.system]);
    if (r.rowCount === 0) throw new Error(`missing system account ${ref.system}`);
    return Number(r.rows[0].id);
  }
  if (create) {
    await q.query(
      "INSERT INTO ledger_accounts (kind, owner_ref) VALUES ('player', $1) ON CONFLICT (owner_ref) DO NOTHING",
      [ref.player],
    );
  }
  const r = await q.query("SELECT id FROM ledger_accounts WHERE owner_ref = $1", [ref.player]);
  if (r.rowCount === 0) throw new Error(`unknown player account ${ref.player}`);
  return Number(r.rows[0].id);
}

async function lockBalance(q: Queryable, accountId: number): Promise<number> {
  await q.query("INSERT INTO ledger_balances (account_id, balance) VALUES ($1, 0) ON CONFLICT DO NOTHING", [accountId]);
  const r = await q.query("SELECT balance FROM ledger_balances WHERE account_id = $1 FOR UPDATE", [accountId]);
  return Number(r.rows[0].balance);
}

/** Run `fn` inside one database transaction. */
export async function withTransaction<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** Move chips inside an open database transaction. */
export async function transfer(client: PoolClient, t: TransferInput): Promise<TransferResult> {
  assertChipAmount(t.amount);
  if (t.idempotencyKey.length === 0) throw new Error("idempotencyKey required");

  const existing = await client.query("SELECT id FROM ledger_transactions WHERE idempotency_key = $1", [t.idempotencyKey]);
  if (existing.rowCount) return { transactionId: Number(existing.rows[0].id), created: false };

  const fromId = await resolveAccount(client, t.from, "player" in t.from);
  const toId = await resolveAccount(client, t.to, "player" in t.to);
  if (fromId === toId) throw new Error("cannot transfer to the same account");

  // Lock in id order to avoid deadlocks between concurrent transfers.
  const [first, second] = fromId < toId ? [fromId, toId] : [toId, fromId];
  const firstBal = await lockBalance(client, first);
  const secondBal = await lockBalance(client, second);
  const fromBal = fromId === first ? firstBal : secondBal;
  const toBal = toId === first ? firstBal : secondBal;

  if ("player" in t.from && fromBal < t.amount) throw new InsufficientChipsError(fromBal, t.amount);

  const ins = await client.query(
    `INSERT INTO ledger_transactions (kind, game, round_ref, idempotency_key, metadata)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [t.kind, t.game ?? null, t.roundRef ?? null, t.idempotencyKey, JSON.stringify(t.metadata ?? {})],
  );
  if (ins.rowCount === 0) {
    const again = await client.query("SELECT id FROM ledger_transactions WHERE idempotency_key = $1", [t.idempotencyKey]);
    return { transactionId: Number(again.rows[0].id), created: false };
  }
  const txId = Number(ins.rows[0].id);
  const newFrom = fromBal - t.amount;
  const newTo = toBal + t.amount;
  await client.query(
    `INSERT INTO ledger_entries (transaction_id, account_id, amount, balance_after) VALUES ($1,$2,$3,$4), ($1,$5,$6,$7)`,
    [txId, fromId, -t.amount, newFrom, toId, t.amount, newTo],
  );
  await client.query("UPDATE ledger_balances SET balance = $2 WHERE account_id = $1", [fromId, newFrom]);
  await client.query("UPDATE ledger_balances SET balance = $2 WHERE account_id = $1", [toId, newTo]);
  return { transactionId: txId, created: true };
}

export class ChipLedger {
  constructor(private readonly pool: Pool) {}

  /** Create the player's wallet and give the one-time starting balance. Safe to call twice. */
  async openWallet(playerId: string, startingChips: number): Promise<TransferResult> {
    return withTransaction(this.pool, (c) =>
      transfer(c, {
        kind: "signup_grant",
        from: { system: "mint" },
        to: { player: playerId },
        amount: startingChips,
        idempotencyKey: `signup:${playerId}`,
      }),
    );
  }

  /** Fixed daily top-up, once per UTC day per player, same amount for everyone. */
  async dailyTopUp(playerId: string, chips: number, utcDay: string): Promise<TransferResult> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(utcDay)) throw new Error("utcDay must be YYYY-MM-DD");
    return withTransaction(this.pool, (c) =>
      transfer(c, {
        kind: "daily_topup",
        from: { system: "mint" },
        to: { player: playerId },
        amount: chips,
        idempotencyKey: `topup:${playerId}:${utcDay}`,
      }),
    );
  }

  async balance(playerId: string): Promise<number> {
    const r = await this.pool.query(
      `SELECT b.balance FROM ledger_balances b JOIN ledger_accounts a ON a.id = b.account_id WHERE a.owner_ref = $1`,
      [playerId],
    );
    return r.rowCount ? Number(r.rows[0].balance) : 0;
  }

  async statement(playerId: string, limit = 100): Promise<LedgerEntryRow[]> {
    const r = await this.pool.query(
      `SELECT e.id, e.transaction_id, t.kind, t.game, t.round_ref, e.amount, e.balance_after, e.created_at
       FROM ledger_entries e
       JOIN ledger_accounts a ON a.id = e.account_id
       JOIN ledger_transactions t ON t.id = e.transaction_id
       WHERE a.owner_ref = $1 ORDER BY e.id DESC LIMIT $2`,
      [playerId, limit],
    );
    return r.rows.map((x) => ({
      entryId: Number(x.id),
      transactionId: Number(x.transaction_id),
      kind: x.kind,
      game: x.game,
      roundRef: x.round_ref,
      amount: Number(x.amount),
      balanceAfter: Number(x.balance_after),
      createdAt: x.created_at,
    }));
  }

  /**
   * Full audit. Returns a list of problems; empty means the books are sound:
   * every transaction sums to zero, every balance_after follows from the
   * previous entry, cached balances match entry history, and the sum of all
   * balances is zero (chips are only created via 'mint').
   */
  async audit(): Promise<string[]> {
    const problems: string[] = [];
    const unbalanced = await this.pool.query(
      `SELECT transaction_id, sum(amount) AS s FROM ledger_entries GROUP BY transaction_id HAVING sum(amount) <> 0`,
    );
    for (const r of unbalanced.rows) problems.push(`transaction ${r.transaction_id} does not sum to zero (${r.s})`);

    const chain = await this.pool.query(
      `SELECT id, account_id FROM (
         SELECT id, account_id, balance_after,
                coalesce(sum(amount) OVER (PARTITION BY account_id ORDER BY id), 0) AS running
         FROM ledger_entries) x WHERE balance_after <> running`,
    );
    for (const r of chain.rows) problems.push(`entry ${r.id} on account ${r.account_id} has wrong balance_after`);

    const cached = await this.pool.query(
      `SELECT b.account_id FROM ledger_balances b
       WHERE b.balance <> coalesce((SELECT sum(amount) FROM ledger_entries e WHERE e.account_id = b.account_id), 0)`,
    );
    for (const r of cached.rows) problems.push(`cached balance for account ${r.account_id} does not match entries`);

    const neg = await this.pool.query(
      `SELECT b.account_id FROM ledger_balances b JOIN ledger_accounts a ON a.id = b.account_id
       WHERE a.kind = 'player' AND b.balance < 0`,
    );
    for (const r of neg.rows) problems.push(`player account ${r.account_id} is negative`);

    const total = await this.pool.query(`SELECT coalesce(sum(balance), 0) AS s FROM ledger_balances`);
    if (Number(total.rows[0].s) !== 0) problems.push(`system-wide balance is ${total.rows[0].s}, expected 0`);
    return problems;
  }
}
