import type { Pool } from "pg";
import type { LedgerEntry, LedgerPort } from "../accounts/ports.js";
import { ChipLedger, transfer, withTransaction } from "./index.js";

/** Adapts the chip ledger to the accounts module's LedgerPort. Credit is idempotent on idempotencyKey. */
export class PgLedgerPort implements LedgerPort {
  private readonly ledger: ChipLedger;
  constructor(private readonly pool: Pool) {
    this.ledger = new ChipLedger(pool);
  }

  async credit(input: { accountId: string; amount: number; reason: "signup_grant" | "daily_topup"; idempotencyKey: string }) {
    return withTransaction(this.pool, async (c) => {
      const t = await transfer(c, {
        kind: input.reason,
        from: { system: "mint" },
        to: { player: input.accountId },
        amount: input.amount,
        idempotencyKey: input.idempotencyKey,
      });
      const e = await c.query(
        `SELECT e.id, e.balance_after FROM ledger_entries e
         JOIN ledger_accounts a ON a.id = e.account_id
         WHERE e.transaction_id = $1 AND a.owner_ref = $2`,
        [t.transactionId, input.accountId],
      );
      return { entryId: String(e.rows[0].id), balanceAfter: Number(e.rows[0].balance_after) };
    });
  }

  getBalance(accountId: string): Promise<number> {
    return this.ledger.balance(accountId);
  }

  async listEntries(accountId: string): Promise<LedgerEntry[]> {
    const rows = await this.ledger.statement(accountId, 10_000);
    return rows
      .map((r) => ({ id: String(r.entryId), accountId, amount: r.amount, reason: r.kind, createdAt: r.createdAt }))
      .reverse();
  }
}
