/**
 * Hot wallet float management (RISKS.md "Hot wallet float cap", "XMR 20-minute output lock").
 *
 *   cap    = max(floor, 2 × p95 hourly withdrawal volume over the trailing 7 days)
 *   target = 75% of cap
 *   hot > cap          → sweep (hot − target) to a fresh cold address
 *   hot < 50% of cap   → refill to target from the warm wallet if one is configured, else alert ops
 *   XMR also refills every 2 h when below target, split into 8 outputs so withdrawals never wait
 *   on one locked change output.
 *
 * Hot/warm/cold are custody locations, not ledger accounts: the ledger already counts all of them as
 * `external`. Only the network fee of a custody move is posted (fees → external).
 *
 * A custody move is recorded (txid NULL) before it is sent. If the send's outcome is unknown, the row
 * keeps txid NULL and blocks further moves in that currency until an operator resolves it.
 */
import type { HDKey } from "@scure/bip32";
import type { Database } from "../db/index.js";
import { move, post } from "../money/ledger.js";
import { formatMajor, MINOR_PER_MAJOR, type Currency } from "../money/units.js";
import { raiseAlert, resolveAlert } from "../ops/alerts.js";
import { p2wpkhAddress, type ChainCurrency, type Network } from "./hd.js";
import { SendRejectedError, type HotWallet, type Output } from "./payout.js";

/** Minimum hot float per currency (RISKS.md): 0.05 BTC, 5 LTC, 2 XMR. */
export const FLOAT_FLOOR: Record<Currency, bigint> = {
  BTC: MINOR_PER_MAJOR.BTC / 20n,
  LTC: MINOR_PER_MAJOR.LTC * 5n,
  XMR: MINOR_PER_MAJOR.XMR * 2n,
};
export const XMR_REFILL_OUTPUTS = 8;
export const XMR_REFILL_EVERY_MS = 2 * 3_600_000;
/** No second custody move in a currency within this window: the first must settle into balances. */
export const CUSTODY_COOLDOWN_MS = 30 * 60_000;
/** Below this, a sweep isn't worth its fee. */
const MIN_SWEEP: Record<Currency, bigint> = { BTC: 100_000n, LTC: 10_000_000n, XMR: 100_000_000_000n };

export interface CustodyConfig {
  hot: HotWallet;
  /** Online wallet that refills the hot wallet. Optional: without it, low float raises an alert for a manual refill from cold. */
  warm?: HotWallet | undefined;
  /** Where sweeps go. */
  coldAddress(): Promise<string>;
}

export type CustodyAction =
  | { action: "none"; balance: bigint; cap: bigint }
  | { action: "sweep" | "refill"; balance: bigint; cap: bigint; amount: bigint; txid: string }
  | { action: "alert"; balance: bigint; cap: bigint; reason: string }
  | { action: "blocked"; reason: string };

/** 95th percentile of hourly volumes over `hours` hours, counting hours with no withdrawals as zero. */
export function p95Hourly(hourlyTotals: bigint[], hours = 168): bigint {
  const all = [...hourlyTotals, ...Array<bigint>(Math.max(0, hours - hourlyTotals.length)).fill(0n)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return all[Math.ceil(0.95 * all.length) - 1] ?? 0n;
}

/** Cold sweep addresses on the cold xpub's internal chain m/1/i; the cursor never reuses an index. */
export function coldSweepAddresses(db: Database, account: HDKey, currency: ChainCurrency, network: Network): () => Promise<string> {
  return async () => {
    const r = await db.query<{ i: number }>("UPDATE cold_sweep_cursors SET next_index = next_index + 1 WHERE currency = $1 RETURNING next_index - 1 AS i", [currency]);
    const i = r.rows[0]?.i;
    if (i === undefined) throw new Error(`no sweep cursor for ${currency}`);
    const child = account.deriveChild(1).deriveChild(i);
    if (!child.publicKey) throw new Error("derivation produced no public key");
    return p2wpkhAddress(child.publicKey, currency, network);
  };
}

export class CustodyManager {
  private readonly clock: () => Date;

  constructor(
    private readonly db: Database,
    private readonly wallets: Partial<Record<Currency, CustodyConfig>>,
    clock?: () => Date,
  ) {
    this.clock = clock ?? (() => new Date());
  }

  async floatCap(currency: Currency): Promise<bigint> {
    const r = await this.db.query<{ s: string }>(
      `SELECT sum(amount)::text AS s FROM withdrawals WHERE currency = $1 AND status = 'sent' AND sent_at > $2::timestamptz - interval '7 days'
       GROUP BY date_trunc('hour', sent_at)`,
      [currency, this.clock().toISOString()],
    );
    const p95 = p95Hourly(r.rows.map((x) => BigInt(x.s)));
    const cap = 2n * p95;
    return cap > FLOAT_FLOOR[currency] ? cap : FLOAT_FLOOR[currency];
  }

  async tickAll(): Promise<Partial<Record<Currency, CustodyAction>>> {
    const out: Partial<Record<Currency, CustodyAction>> = {};
    for (const c of Object.keys(this.wallets) as Currency[]) {
      try {
        out[c] = await this.tick(c);
      } catch (e) {
        await raiseAlert(this.db, { kind: "custody", key: `custody_error:${c}`, severity: "warning", message: `${c} custody check failed: ${e instanceof Error ? e.message : String(e)}` });
      }
    }
    return out;
  }

  async tick(currency: Currency): Promise<CustodyAction> {
    const cfg = this.wallets[currency];
    if (!cfg) throw new Error(`no hot wallet configured for ${currency}`);
    const now = this.clock();

    const open = await this.db.query<{ id: string }>("SELECT id::text AS id FROM custody_transfers WHERE currency = $1 AND txid IS NULL", [currency]);
    if (open.rows.length > 0) {
      const reason = `custody transfer ${open.rows[0]!.id} has an unknown outcome; resolve it before further moves`;
      await raiseAlert(this.db, { kind: "custody", key: `custody_unresolved:${currency}`, severity: "critical", message: reason });
      return { action: "blocked", reason };
    }
    await resolveAlert(this.db, `custody_error:${currency}`);

    const [cap, balance] = [await this.floatCap(currency), await cfg.hot.spendableBalance()];
    const target = (cap * 3n) / 4n;
    const last = await this.db.query<{ direction: string; at: Date | string }>(
      "SELECT direction, created_at AS at FROM custody_transfers WHERE currency = $1 ORDER BY created_at DESC, id DESC LIMIT 1",
      [currency],
    );
    const lastAt = last.rows[0] ? new Date(last.rows[0].at).getTime() : 0;
    const cooling = now.getTime() - lastAt < CUSTODY_COOLDOWN_MS;

    if (balance > cap) {
      await resolveAlert(this.db, `hot_low:${currency}`);
      const amount = balance - target;
      if (cooling || amount < MIN_SWEEP[currency]) return { action: "none", balance, cap };
      const dest = await cfg.coldAddress();
      return this.transfer(currency, "sweep_to_cold", cfg.hot, [{ address: dest, amount }], dest, balance, cap);
    }

    const lastRefill = await this.db.query<{ at: Date | string }>(
      "SELECT created_at AS at FROM custody_transfers WHERE currency = $1 AND direction = 'refill_from_warm' ORDER BY created_at DESC LIMIT 1",
      [currency],
    );
    const sinceRefill = now.getTime() - (lastRefill.rows[0] ? new Date(lastRefill.rows[0].at).getTime() : 0);
    const low = balance * 2n < cap;
    const xmrPeriodic = currency === "XMR" && balance < target && sinceRefill >= XMR_REFILL_EVERY_MS;
    if (!low && !xmrPeriodic) {
      await resolveAlert(this.db, `hot_low:${currency}`);
      return { action: "none", balance, cap };
    }
    if (cooling) return { action: "none", balance, cap };

    const need = target - balance;
    if (!cfg.warm) {
      const reason = `${currency} hot wallet at ${formatMajor(balance, currency)} (cap ${formatMajor(cap, currency)}); refill ${formatMajor(need, currency)} from cold`;
      if (low) await raiseAlert(this.db, { kind: "custody", key: `hot_low:${currency}`, severity: "warning", message: reason });
      return { action: "alert", balance, cap, reason };
    }
    const hotAddress = await cfg.hot.receiveAddress();
    const outputs = currency === "XMR" ? splitOutputs(hotAddress, need, XMR_REFILL_OUTPUTS) : [{ address: hotAddress, amount: need }];
    try {
      return await this.transfer(currency, "refill_from_warm", cfg.warm, outputs, hotAddress, balance, cap);
    } catch (e) {
      if (!(e instanceof SendRejectedError)) throw e;
      const reason = `warm wallet could not refill ${currency}: ${e.message}; refill from cold`;
      await raiseAlert(this.db, { kind: "custody", key: `hot_low:${currency}`, severity: "critical", message: reason });
      return { action: "alert", balance, cap, reason };
    }
  }

  /** Operator: record the outcome of a custody move whose send was interrupted. */
  async resolve(id: string, outcome: { txid: string; networkFee: bigint } | "not_sent"): Promise<void> {
    await this.db.transaction(async (tx) => {
      const r = await tx.query<{ currency: Currency }>("SELECT currency FROM custody_transfers WHERE id = $1 AND txid IS NULL FOR UPDATE", [id]);
      const row = r.rows[0];
      if (!row) throw new Error(`custody transfer ${id} is not awaiting resolution`);
      if (outcome === "not_sent") await tx.query("DELETE FROM custody_transfers WHERE id = $1", [id]);
      else await this.record(tx, id, row.currency, outcome.txid, outcome.networkFee);
    });
    const c = await this.db.query<{ n: string }>("SELECT count(*)::text AS n FROM custody_transfers WHERE txid IS NULL");
    if (c.rows[0]?.n === "0") for (const cur of ["BTC", "LTC", "XMR"]) await resolveAlert(this.db, `custody_unresolved:${cur}`);
  }

  private async transfer(
    currency: Currency, direction: "sweep_to_cold" | "refill_from_warm", from: HotWallet, outputs: Output[], dest: string, balance: bigint, cap: bigint,
  ): Promise<CustodyAction> {
    const amount = outputs.reduce((a, o) => a + o.amount, 0n);
    const ins = await this.db.query<{ id: string }>(
      "INSERT INTO custody_transfers (currency, direction, amount, destination, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING id::text AS id",
      [currency, direction, amount.toString(), dest, this.clock().toISOString()],
    );
    const id = ins.rows[0]!.id;
    let sent: { txid: string; networkFee: bigint };
    try {
      sent = await from.send(outputs, `custody:${id}`);
    } catch (e) {
      // A definite refusal sent nothing: drop the record. Anything else stays open and blocks.
      if (e instanceof SendRejectedError) await this.db.query("DELETE FROM custody_transfers WHERE id = $1", [id]);
      throw e;
    }
    await this.db.transaction((tx) => this.record(tx, id, currency, sent.txid, sent.networkFee));
    return { action: direction === "sweep_to_cold" ? "sweep" : "refill", balance, cap, amount, txid: sent.txid };
  }

  private async record(tx: Parameters<Parameters<Database["transaction"]>[0]>[0], id: string, currency: Currency, txid: string, networkFee: bigint): Promise<void> {
    let feeTx: string | null = null;
    if (networkFee > 0n) {
      const p = await post(tx, {
        kind: "network_fee", currency, idempotencyKey: `custody:fee:${id}`, ref: `custody:${id}`,
        legs: move({ system: "fees" }, { system: "external" }, networkFee), metadata: { txid },
      });
      feeTx = p.transactionId.toString();
    }
    await tx.query("UPDATE custody_transfers SET txid = $2, network_fee = $3, fee_tx_id = $4 WHERE id = $1", [id, txid, networkFee.toString(), feeTx]);
  }
}

/** Split `amount` into `n` outputs to one address; the remainder goes on the first. */
export function splitOutputs(address: string, amount: bigint, n: number): Output[] {
  const each = amount / BigInt(n);
  if (each <= 0n) return [{ address, amount }];
  return Array.from({ length: n }, (_, i) => ({ address, amount: each + (i === 0 ? amount - each * BigInt(n) : 0n) }));
}
