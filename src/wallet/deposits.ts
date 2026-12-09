/**
 * Deposit processor: the single place chain/Lightning/XMR observations turn into ledger credits.
 *
 * Observations can arrive any number of times, in any order, from any source.
 * Processing is idempotent: the deposit row is unique on (currency, txid, vout),
 * and the ledger credit uses the key `deposit:<currency>:<txid>:<vout>`, so a
 * replayed observation never credits twice.
 */
import type { Database, Db } from "../db/index.js";
import { houseShardFor, post, type Leg } from "../money/ledger.js";
import { toMinor, type Currency } from "../money/units.js";
import { requiredConfirmations, type Rail } from "./policy.js";
import { quoteForSnapshot, usdCentsFor } from "./prices.js";

export interface DepositObservation {
  currency: Currency;
  rail: Rail;
  txid: string;
  vout: number;
  playerRef: string;
  address?: string;
  amount: bigint;
  confirmations: number;
  /** False when the source says the transaction is gone (reorged out / dropped / double-spent). */
  inChain: boolean;
  /** Set when the deposit must not be credited automatically (e.g. XMR with a non-zero unlock_time). */
  holdReason?: string | undefined;
}

export type DepositOutcome = "ignored" | "seen" | "confirming" | "credited" | "already_credited" | "reversed" | "already_reversed" | "held";

export class DepositMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DepositMismatchError";
  }
}

interface DepositRow {
  id: string;
  player_ref: string;
  amount: string;
  status: "seen" | "credited" | "reversed";
  required_confirmations: number;
}

export function depositKey(o: Pick<DepositObservation, "currency" | "txid" | "vout">): string {
  return `deposit:${o.currency}:${o.txid}:${o.vout}`;
}

function validate(o: DepositObservation): void {
  if (!/^[0-9a-f]{64}$/.test(o.txid)) throw new RangeError(`txid must be 64 lowercase hex chars: ${o.txid}`);
  if (!Number.isInteger(o.vout) || o.vout < 0) throw new RangeError(`bad vout ${o.vout}`);
  if (typeof o.amount !== "bigint" || o.amount <= 0n) throw new RangeError(`bad amount ${String(o.amount)}`);
  if (!Number.isInteger(o.confirmations) || o.confirmations < 0) throw new RangeError(`bad confirmations ${o.confirmations}`);
  if (!o.playerRef) throw new RangeError("playerRef required");
}

export class DepositProcessor {
  constructor(private readonly db: Database, private readonly clock: () => Date = () => new Date()) {}

  process(o: DepositObservation): Promise<DepositOutcome> {
    validate(o);
    return this.db.transaction((tx) => this.processIn(tx, o));
  }

  private async processIn(tx: Db, o: DepositObservation): Promise<DepositOutcome> {
    const existing = await tx.query<DepositRow>(
      `SELECT id::text AS id, player_ref, amount::text AS amount, status, required_confirmations
       FROM deposits WHERE currency = $1 AND txid = $2 AND vout = $3 FOR UPDATE`,
      [o.currency, o.txid, o.vout],
    );
    let row = existing.rows[0];

    if (!row) {
      if (!o.inChain) return "ignored";
      const required = requiredConfirmations(o.currency, o.rail, o.amount);
      const ins = await tx.query<DepositRow>(
        `INSERT INTO deposits (currency, rail, txid, vout, player_ref, address, amount, confirmations, required_confirmations)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (currency, txid, vout) DO NOTHING
         RETURNING id::text AS id, player_ref, amount::text AS amount, status, required_confirmations`,
        [o.currency, o.rail, o.txid, o.vout, o.playerRef, o.address ?? null, o.amount.toString(), o.confirmations, required],
      );
      row = ins.rows[0];
      if (!row) {
        // Inserted concurrently by another worker between our SELECT and INSERT: lock and continue.
        row = (await tx.query<DepositRow>(
          `SELECT id::text AS id, player_ref, amount::text AS amount, status, required_confirmations
           FROM deposits WHERE currency = $1 AND txid = $2 AND vout = $3 FOR UPDATE`,
          [o.currency, o.txid, o.vout],
        )).rows[0]!;
      }
    }

    if (row.player_ref !== o.playerRef || toMinor(row.amount) !== o.amount) {
      throw new DepositMismatchError(
        `deposit ${o.currency}:${o.txid}:${o.vout} stored as ${row.player_ref}/${row.amount}, observed ${o.playerRef}/${o.amount}`,
      );
    }

    if (row.status === "reversed") return "already_reversed";

    if (!o.inChain) {
      if (row.status === "seen") {
        await tx.query("UPDATE deposits SET confirmations = 0 WHERE id = $1", [row.id]);
        return "seen";
      }
      return this.reverse(tx, row, o);
    }

    await tx.query("UPDATE deposits SET confirmations = $2 WHERE id = $1", [row.id, o.confirmations]);
    if (row.status === "credited") return "already_credited";

    if (o.holdReason) {
      await this.hold(tx, o.playerRef, "deposit_held", { deposit: depositKey(o), reason: o.holdReason });
      return "held";
    }
    if (o.confirmations < row.required_confirmations) return o.confirmations === 0 ? "seen" : "confirming";

    const credit = await post(tx, {
      kind: "deposit",
      currency: o.currency,
      idempotencyKey: depositKey(o),
      ref: `deposit:${row.id}`,
      legs: [
        { account: { system: "external" }, amount: -o.amount },
        { account: { player: o.playerRef }, amount: o.amount },
      ],
      metadata: { rail: o.rail, txid: o.txid, vout: o.vout },
    });
    const quote = await quoteForSnapshot(tx, o.currency, this.clock());
    await tx.query(
      `UPDATE deposits SET status = 'credited', ledger_tx_id = $2, credited_at = $3, usd_cents = $4, usd_basis = $5 WHERE id = $1`,
      [
        row.id,
        credit.transactionId.toString(),
        this.clock().toISOString(),
        quote ? usdCentsFor(o.amount, o.currency, quote.centsPerMajor).toString() : null,
        quote?.basis ?? null,
      ],
    );
    return "credited";
  }

  /**
   * A credited deposit left the chain. Take the money back from the player as far as their balance
   * allows; any shortfall (already wagered or withdrawn) is absorbed by the house and recorded,
   * and the account is put on hold for review.
   */
  private async reverse(tx: Db, row: DepositRow, o: DepositObservation): Promise<DepositOutcome> {
    const amount = toMinor(row.amount);
    const bal = await tx.query<{ b: string | null }>(
      `SELECT (SELECT e.balance_after FROM money_entries e WHERE e.account_id = a.id ORDER BY e.id DESC LIMIT 1)::text AS b
       FROM money_accounts a WHERE a.kind = 'player' AND a.currency = $1 AND a.owner_ref = $2 FOR UPDATE`,
      [o.currency, o.playerRef],
    );
    const available = toMinor(bal.rows[0]?.b ?? "0");
    const fromPlayer = available < amount ? available : amount;
    const shortfall = amount - fromPlayer;
    const legs: Leg[] = [{ account: { system: "external" }, amount }];
    if (fromPlayer > 0n) legs.push({ account: { player: o.playerRef }, amount: -fromPlayer });
    if (shortfall > 0n) legs.push({ account: { system: "house", shard: houseShardFor(o.playerRef) }, amount: -shortfall });
    const rev = await post(tx, {
      kind: "deposit_reversal",
      currency: o.currency,
      idempotencyKey: `reversal:${o.currency}:${o.txid}:${o.vout}`,
      ref: `deposit:${row.id}`,
      legs,
      metadata: { txid: o.txid, vout: o.vout, shortfall: shortfall.toString() },
    });
    await tx.query(
      `UPDATE deposits SET status = 'reversed', reversal_tx_id = $2, reversed_at = $3 WHERE id = $1`,
      [row.id, rev.transactionId.toString(), this.clock().toISOString()],
    );
    await this.hold(tx, o.playerRef, "deposit_reversed", { deposit: depositKey(o), shortfall: shortfall.toString() });
    return "reversed";
  }

  private async hold(tx: Db, playerRef: string, reason: string, detail: Record<string, unknown>): Promise<void> {
    const open = await tx.query(
      "SELECT 1 FROM account_holds WHERE player_ref = $1 AND reason = $2 AND detail = $3::jsonb AND cleared_at IS NULL",
      [playerRef, reason, JSON.stringify(detail)],
    );
    if (open.rows.length === 0) {
      await tx.query("INSERT INTO account_holds (player_ref, reason, detail) VALUES ($1, $2, $3)", [playerRef, reason, JSON.stringify(detail)]);
    }
  }
}
