/**
 * Withdrawals: request → (auto-approve | manual review) → send worker → sent, or released back.
 *
 * Money only moves through the ledger:
 *   request         withdrawal_reserve   player −amount, pending_withdrawal +amount
 *   sent            withdrawal_send      pending −amount, external +net, fees +fee_charged
 *                   network_fee          fees −paid, external +paid      (what the network actually took)
 *   failed/rejected withdrawal_release   pending −amount, player +amount
 *
 * Double-send safety: a withdrawal is marked `sending` and committed BEFORE the node is called.
 * If the call's outcome is unknown (timeout, crash), the row stays `sending` and is never re-sent;
 * reconcile() looks the send up on the node and settles it, or hands it to a human (`needs_reconcile`).
 */
import { randomBytes } from "node:crypto";
import type { Database, Db } from "../db/index.js";
import { InsufficientFundsError, move, post, type Leg } from "../money/ledger.js";
import { isCurrency, type Currency } from "../money/units.js";
import { raiseAlert, resolveAlert } from "../ops/alerts.js";
import type { Network } from "./hd.js";
import { SendRejectedError, type DecodedInvoice, type RailLookup, type SendResult, type WithdrawalPayment, type WithdrawalRail } from "./payout.js";
import { LIGHTNING_MAX_SATS, WITHDRAWAL_FEE, type Rail } from "./policy.js";
import { quoteForSnapshot, usdCentsFor } from "./prices.js";
import { isLightningInvoiceForNetwork, isValidWithdrawalAddress } from "./withdrawal-address.js";

export type RailKey = "BTC:onchain" | "BTC:lightning" | "LTC:onchain" | "XMR:xmr";
export type WithdrawalStatus = "pending_review" | "approved" | "sending" | "sent" | "failed" | "rejected" | "cancelled" | "needs_reconcile";

/** Smallest amount that must ARRIVE (net of our fee), per rail. */
export const MIN_NET: Record<RailKey, bigint> = {
  "BTC:onchain": 50_000n, // keeps outputs far above dust and fees a small share
  "BTC:lightning": 1_000n,
  "LTC:onchain": 1_000_000n, // 0.01 LTC
  "XMR:xmr": 10_000_000_000n, // 0.01 XMR
};

/** Virtual size we charge for on a BTC payout: one P2WPKH input, a payout output and change. */
export const BTC_PAYOUT_VBYTES = 141n;
/** Above this (in sats, or its USD equivalent), a human always reviews. */
export const MANUAL_REVIEW_SATS = 5_000_000n;
const TIER2_USD_CENTS = 200_000n; // 2,000 USD
const TIER3_USD_CENTS = 1_000_000n; // 10,000 USD
const NEW_ACCOUNT_MS = 24 * 3_600_000;
/** An unknown send is looked up on the node after this long. */
export const RECONCILE_GRACE_MS = 120_000;
/** Request-to-broadcast target for auto-approved withdrawals (docs/spec/money.md). */
export const LATENCY_TARGET_MS = 60_000;

export class WithdrawalError extends Error {
  constructor(
    public readonly code: "bad_request" | "insufficient_funds" | "held" | "unavailable" | "conflict" | "not_found",
    message: string,
  ) {
    super(message);
    this.name = "WithdrawalError";
  }
}

export interface WithdrawalDeps {
  network: Network;
  rails: Partial<Record<RailKey, WithdrawalRail>>;
  /** Decodes BOLT11 invoices (LND); required for Lightning withdrawals. */
  invoices?: { decode(invoice: string): Promise<DecodedInvoice> } | undefined;
  /** Current BTC fee rate in sat/vB from the hot node; required for on-chain BTC. */
  btcFeeRate?: (() => Promise<bigint>) | undefined;
  /** Full address check by monero-wallet-rpc (checksum); optional extra on top of the local check. */
  xmrValidate?: ((address: string) => Promise<boolean>) | undefined;
  /** Verified KYC tier of a player (0–3). */
  kycTier(playerRef: string): Promise<number>;
  clock?: (() => Date) | undefined;
}

export interface WithdrawalRequest {
  currency: string;
  /** Required for BTC (lightning | onchain); implied for LTC and XMR. */
  rail?: string | undefined;
  destination: string;
  /** What leaves the balance, fee included. Lightning: taken from the invoice; if given it must match. */
  amount?: bigint | undefined;
  requestId: string;
}

export interface PublicWithdrawal {
  id: string;
  currency: Currency;
  rail: Rail;
  destination: string;
  amount: string;
  fee: string;
  netAmount: string;
  status: WithdrawalStatus;
  txid: string | null;
  requestedAt: string;
  sentAt: string | null;
}

export interface AdminWithdrawal extends PublicWithdrawal {
  playerRef: string;
  autoApproved: boolean;
  reviewReasons: string[];
  reviewedBy: string | null;
  failure: string | null;
  networkFee: string | null;
  attempts: number;
  usdCents: string | null;
}

interface Row {
  id: string;
  player_ref: string;
  request_id: string;
  currency: Currency;
  rail: Rail;
  destination: string;
  amount: string;
  fee_charged: string;
  net_amount: string;
  usd_cents: string | null;
  status: WithdrawalStatus;
  auto_approved: boolean;
  review_reasons: string[];
  reviewed_by: string | null;
  txid: string | null;
  network_fee: string | null;
  failure: string | null;
  attempts: number;
  requested_at: Date | string;
  sending_at: Date | string | null;
  sent_at: Date | string | null;
}

const COLS = `id, player_ref, request_id, currency, rail, destination, amount::text AS amount, fee_charged::text AS fee_charged,
  net_amount::text AS net_amount, usd_cents::text AS usd_cents, status, auto_approved, review_reasons, reviewed_by, txid,
  network_fee::text AS network_fee, failure, attempts, requested_at, sending_at, sent_at`;

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

function toPublic(r: Row): PublicWithdrawal {
  return {
    id: r.id, currency: r.currency, rail: r.rail, destination: r.destination, amount: r.amount, fee: r.fee_charged,
    netAmount: r.net_amount, status: r.status, txid: r.txid, requestedAt: iso(r.requested_at)!, sentAt: iso(r.sent_at),
  };
}

function toAdmin(r: Row): AdminWithdrawal {
  return {
    ...toPublic(r), playerRef: r.player_ref, autoApproved: r.auto_approved, reviewReasons: r.review_reasons, reviewedBy: r.reviewed_by,
    failure: r.failure, networkFee: r.network_fee, attempts: r.attempts, usdCents: r.usd_cents,
  };
}

function railKey(currency: Currency, rail: Rail): RailKey {
  return `${currency}:${rail}` as RailKey;
}

function payment(r: Row): WithdrawalPayment {
  return { id: r.id, destination: r.destination, amount: BigInt(r.net_amount), sendingAt: new Date(r.sending_at ?? r.requested_at) };
}

export class WithdrawalService {
  private readonly clock: () => Date;

  constructor(private readonly db: Database, private readonly deps: WithdrawalDeps) {
    this.clock = deps.clock ?? (() => new Date());
  }

  // ------------------------------------------------------------------ player side

  async request(playerRef: string, input: WithdrawalRequest): Promise<PublicWithdrawal> {
    if (typeof input.requestId !== "string" || !/^[\w-]{1,64}$/.test(input.requestId)) throw new WithdrawalError("bad_request", "requestId must be 1-64 letters, digits, - or _");
    const existing = await this.byRequest(playerRef, input.requestId);
    if (existing) return this.replayed(existing, input);

    if (!isCurrency(input.currency)) throw new WithdrawalError("bad_request", "unknown currency");
    const currency = input.currency;
    const rail = this.railFor(currency, input.rail);
    const key = railKey(currency, rail);
    if (!this.deps.rails[key]) throw new WithdrawalError("unavailable", `${currency} ${rail} withdrawals are not enabled`);
    const destination = String(input.destination ?? "").trim();

    let amount: bigint;
    let fee: bigint;
    if (rail === "lightning") {
      if (!isLightningInvoiceForNetwork(destination, this.deps.network)) throw new WithdrawalError("bad_request", "not a Lightning invoice for this network");
      if (!this.deps.invoices) throw new WithdrawalError("unavailable", "Lightning withdrawals are not enabled");
      const inv = await this.deps.invoices.decode(destination).catch(() => {
        throw new WithdrawalError("bad_request", "invoice could not be decoded");
      });
      if (inv.amountSats <= 0n) throw new WithdrawalError("bad_request", "invoice must specify an amount");
      if (inv.amountSats > LIGHTNING_MAX_SATS) throw new WithdrawalError("bad_request", `Lightning withdrawals are capped at ${LIGHTNING_MAX_SATS} sats; use on-chain`);
      if (inv.expiresAt.getTime() - this.clock().getTime() < 10 * 60_000) throw new WithdrawalError("bad_request", "invoice expires in under 10 minutes");
      fee = 0n;
      amount = inv.amountSats;
      if (input.amount !== undefined && input.amount !== amount) throw new WithdrawalError("bad_request", "amount does not match the invoice");
    } else {
      if (!isValidWithdrawalAddress(currency, this.deps.network, destination)) throw new WithdrawalError("bad_request", `not a valid ${currency} address for this network`);
      if (currency === "XMR" && this.deps.xmrValidate && !(await this.deps.xmrValidate(destination))) throw new WithdrawalError("bad_request", "not a valid XMR address");
      if (typeof input.amount !== "bigint" || input.amount <= 0n) throw new WithdrawalError("bad_request", "amount must be a positive integer in minor units");
      amount = input.amount;
      fee = await this.feeFor(currency, rail);
    }
    const net = amount - fee;
    if (net < MIN_NET[key]) throw new WithdrawalError("bad_request", `minimum ${key} withdrawal is ${MIN_NET[key] + fee} including the ${fee} fee`);

    if (await this.isHeld(this.db, playerRef)) throw new WithdrawalError("held", "withdrawals are on hold for this account; contact support");
    const usd = await quoteForSnapshot(this.db, currency, this.clock());
    const usdCents = usd ? usdCentsFor(amount, currency, usd.centsPerMajor) : null;

    const id = randomBytes(10).toString("hex");
    try {
      await this.db.transaction(async (tx) => {
        // Serialise one player's requests so the review rules see a consistent history.
        await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`withdraw:${playerRef}`]);
        if (await this.isHeld(tx, playerRef)) throw new WithdrawalError("held", "withdrawals are on hold for this account; contact support");
        const reserve = await post(tx, {
          kind: "withdrawal_reserve", currency, idempotencyKey: `wd:reserve:${id}`, ref: id,
          legs: move({ player: playerRef }, { system: "pending_withdrawal" }, amount),
        });
        const reasons = await this.reviewReasons(tx, playerRef, currency, amount, usdCents);
        const auto = reasons.length === 0;
        const now = this.clock().toISOString();
        await tx.query(
          `INSERT INTO withdrawals (id, player_ref, request_id, currency, rail, destination, amount, fee_charged, net_amount, usd_cents,
             status, auto_approved, review_reasons, reserve_tx_id, requested_at, approved_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [id, playerRef, input.requestId, currency, rail, destination, amount.toString(), fee.toString(), net.toString(),
            usdCents?.toString() ?? null, auto ? "approved" : "pending_review", auto, JSON.stringify(reasons),
            reserve.transactionId.toString(), now, auto ? now : null],
        );
      });
    } catch (e) {
      if (e instanceof InsufficientFundsError) throw new WithdrawalError("insufficient_funds", "balance is too low for this withdrawal");
      // A concurrent request with the same requestId won the race: return that one.
      if (e instanceof Error && /withdrawals_player_ref_request_id_key|duplicate key/.test(e.message)) {
        const raced = await this.byRequest(playerRef, input.requestId);
        if (raced) return this.replayed(raced, input);
      }
      throw e;
    }
    return toPublic((await this.row(this.db, id))!);
  }

  /** Fee and minimum for a rail, for the withdrawal form. Lightning has no fee; the invoice sets the amount. */
  async quote(currency: string, rail: string | undefined): Promise<{ fee: string; minAmount: string; maxAmount: string | null }> {
    if (!isCurrency(currency)) throw new WithdrawalError("bad_request", "unknown currency");
    const r = this.railFor(currency, rail);
    const key = railKey(currency, r);
    if (!this.deps.rails[key]) throw new WithdrawalError("unavailable", `${currency} ${r} withdrawals are not enabled`);
    const fee = r === "lightning" ? 0n : await this.feeFor(currency, r);
    return { fee: fee.toString(), minAmount: (MIN_NET[key] + fee).toString(), maxAmount: r === "lightning" ? LIGHTNING_MAX_SATS.toString() : null };
  }

  async list(playerRef: string, limit = 50): Promise<PublicWithdrawal[]> {
    const r = await this.db.query<Row>(`SELECT ${COLS} FROM withdrawals WHERE player_ref = $1 ORDER BY requested_at DESC, id LIMIT $2`, [playerRef, Math.min(Math.max(limit, 1), 200)]);
    return r.rows.map(toPublic);
  }

  /** Player cancel: only before the send starts. */
  async cancel(playerRef: string, id: string): Promise<PublicWithdrawal> {
    return this.db.transaction(async (tx) => {
      const r = await this.lock(tx, id);
      if (!r || r.player_ref !== playerRef) throw new WithdrawalError("not_found", "no such withdrawal");
      if (r.status !== "pending_review" && r.status !== "approved") throw new WithdrawalError("conflict", `a ${r.status} withdrawal cannot be cancelled`);
      await this.release(tx, r, "cancelled", null, "cancelled by player");
      return toPublic((await this.row(tx, id))!);
    });
  }

  // ------------------------------------------------------------------ operator side

  async get(id: string): Promise<AdminWithdrawal | null> {
    const r = await this.row(this.db, id);
    return r ? toAdmin(r) : null;
  }

  async queue(status: WithdrawalStatus = "pending_review"): Promise<AdminWithdrawal[]> {
    const r = await this.db.query<Row>(`SELECT ${COLS} FROM withdrawals WHERE status = $1 ORDER BY requested_at, id LIMIT 500`, [status]);
    return r.rows.map(toAdmin);
  }

  async approve(id: string, reviewer: string): Promise<AdminWithdrawal> {
    return this.db.transaction(async (tx) => {
      const r = await this.lock(tx, id);
      if (!r) throw new WithdrawalError("not_found", "no such withdrawal");
      if (r.status !== "pending_review") throw new WithdrawalError("conflict", `a ${r.status} withdrawal cannot be approved`);
      if (await this.isHeld(tx, r.player_ref)) throw new WithdrawalError("held", "the account has an open hold; clear it first");
      await tx.query("UPDATE withdrawals SET status = 'approved', approved_at = $2, reviewed_by = $3 WHERE id = $1", [id, this.clock().toISOString(), reviewer]);
      return toAdmin((await this.row(tx, id))!);
    });
  }

  async reject(id: string, reviewer: string, reason: string): Promise<AdminWithdrawal> {
    return this.db.transaction(async (tx) => {
      const r = await this.lock(tx, id);
      if (!r) throw new WithdrawalError("not_found", "no such withdrawal");
      if (r.status !== "pending_review" && r.status !== "approved") throw new WithdrawalError("conflict", `a ${r.status} withdrawal cannot be rejected`);
      await this.release(tx, r, "rejected", reviewer, reason);
      return toAdmin((await this.row(tx, id))!);
    });
  }

  /** Operator found the payment on chain / on the node. */
  async resolveSent(id: string, reviewer: string, txid: string, networkFee: bigint): Promise<AdminWithdrawal> {
    if (!txid || networkFee < 0n) throw new WithdrawalError("bad_request", "txid and a non-negative network fee are required");
    await this.db.transaction(async (tx) => {
      const r = await this.lock(tx, id);
      if (!r) throw new WithdrawalError("not_found", "no such withdrawal");
      if (r.status !== "needs_reconcile" && r.status !== "sending") throw new WithdrawalError("conflict", `a ${r.status} withdrawal is not awaiting reconciliation`);
      await this.settle(tx, r, { txid, networkFee });
      await tx.query("UPDATE withdrawals SET reviewed_by = $2 WHERE id = $1", [id, reviewer]);
    });
    await resolveAlert(this.db, `withdrawal_reconcile:${id}`);
    return (await this.get(id))!;
  }

  /** Operator confirmed nothing left the hot wallet: return the funds. */
  async resolveNotSent(id: string, reviewer: string): Promise<AdminWithdrawal> {
    await this.db.transaction(async (tx) => {
      const r = await this.lock(tx, id);
      if (!r) throw new WithdrawalError("not_found", "no such withdrawal");
      if (r.status !== "needs_reconcile") throw new WithdrawalError("conflict", `a ${r.status} withdrawal is not awaiting reconciliation`);
      await this.release(tx, r, "failed", reviewer, "not sent (confirmed by operator)");
    });
    await resolveAlert(this.db, `withdrawal_reconcile:${id}`);
    return (await this.get(id))!;
  }

  // ------------------------------------------------------------------ worker

  /** Send approved withdrawals, oldest first. Returns how many were sent. */
  async processApproved(max = 20): Promise<number> {
    let sent = 0;
    const stalled = new Set<RailKey>();
    for (let i = 0; i < max; i++) {
      const enabled = (Object.keys(this.deps.rails) as RailKey[]).filter((k) => !stalled.has(k));
      if (enabled.length === 0) break;
      const claimed = await this.claim(enabled);
      if (!claimed) break;
      const key = railKey(claimed.currency, claimed.rail);
      let result: SendResult;
      try {
        result = await this.deps.rails[key]!.pay(payment(claimed));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (e instanceof SendRejectedError && !e.retryable) {
          await this.db.transaction(async (tx) => {
            const r = await this.lock(tx, claimed.id);
            if (r?.status === "sending") await this.release(tx, r, "failed", null, msg);
          });
        } else if (e instanceof SendRejectedError) {
          await this.db.query("UPDATE withdrawals SET status = 'approved', sending_at = NULL, failure = $2 WHERE id = $1 AND status = 'sending'", [claimed.id, msg]);
          await raiseAlert(this.db, { kind: "hot_wallet", key: `hot_wallet_refused:${key}`, severity: "critical", message: `${key} payouts refused: ${msg}`, detail: { withdrawal: claimed.id } });
          stalled.add(key);
        } else {
          // Unknown outcome. Leave it `sending`: reconcile() decides after the grace period.
          await this.db.query("UPDATE withdrawals SET failure = $2 WHERE id = $1 AND status = 'sending'", [claimed.id, `unknown send outcome: ${msg}`]);
        }
        continue;
      }
      await this.db.transaction(async (tx) => {
        const r = await this.lock(tx, claimed.id);
        if (r?.status === "sending") await this.settle(tx, r, result);
      });
      await resolveAlert(this.db, `hot_wallet_refused:${key}`);
      sent++;
    }
    return sent;
  }

  /**
   * Resolve sends whose outcome is unknown: `sending` past the grace period, and `needs_reconcile`.
   * Only a definite answer from the node changes money; "not found" goes to a human.
   */
  async reconcile(): Promise<{ settled: number; failed: number; escalated: number }> {
    const cutoff = new Date(this.clock().getTime() - RECONCILE_GRACE_MS).toISOString();
    const rows = await this.db.query<Row>(
      `SELECT ${COLS} FROM withdrawals WHERE (status = 'sending' AND sending_at < $1) OR status = 'needs_reconcile' ORDER BY sending_at LIMIT 200`,
      [cutoff],
    );
    const out = { settled: 0, failed: 0, escalated: 0 };
    for (const row of rows.rows) {
      const rail = this.deps.rails[railKey(row.currency, row.rail)];
      let found: RailLookup;
      try {
        found = rail ? await rail.lookup(payment(row)) : { state: "not_found" };
      } catch {
        found = { state: "pending" }; // node unreachable: try again next pass
      }
      await this.db.transaction(async (tx) => {
        const r = await this.lock(tx, row.id);
        if (!r || (r.status !== "sending" && r.status !== "needs_reconcile")) return;
        if (found.state === "sent") {
          await this.settle(tx, r, found);
          out.settled++;
        } else if (found.state === "failed") {
          await this.release(tx, r, "failed", null, "payment failed on the node");
          out.failed++;
        } else if (found.state === "not_found" && r.status === "sending") {
          await tx.query("UPDATE withdrawals SET status = 'needs_reconcile' WHERE id = $1", [r.id]);
          out.escalated++;
        }
      });
      if (found.state === "sent" || found.state === "failed") await resolveAlert(this.db, `withdrawal_reconcile:${row.id}`);
      else {
        await raiseAlert(this.db, {
          kind: "withdrawal_reconcile", key: `withdrawal_reconcile:${row.id}`, severity: "critical",
          message: `Withdrawal ${row.id} (${row.currency} ${row.rail}) has an unknown send outcome; check the node and resolve it manually.`,
          detail: { id: row.id, lookup: found.state },
        });
      }
    }
    return out;
  }

  /** Median request-to-broadcast time of auto-approved withdrawals sent in the window. Alerts above target. */
  async checkLatency(windowMs = 3_600_000, minSamples = 5): Promise<{ samples: number; medianMs: number | null }> {
    const since = new Date(this.clock().getTime() - windowMs).toISOString();
    const r = await this.db.query<{ ms: string }>(
      `SELECT (extract(epoch FROM (sent_at - requested_at)) * 1000)::bigint::text AS ms FROM withdrawals
       WHERE status = 'sent' AND auto_approved AND sent_at >= $1 ORDER BY 1`,
      [since],
    );
    const ms = r.rows.map((x) => Number(x.ms)).sort((a, b) => a - b);
    const medianMs = ms.length ? ms[Math.floor((ms.length - 1) / 2)]! : null;
    if (ms.length >= minSamples && medianMs !== null && medianMs > LATENCY_TARGET_MS) {
      await raiseAlert(this.db, { kind: "withdrawal_latency", key: "withdrawal_latency", severity: "warning", message: `Median auto-approved withdrawal took ${Math.round(medianMs / 1000)} s (target 60 s).` });
    } else if (ms.length >= minSamples) {
      await resolveAlert(this.db, "withdrawal_latency");
    }
    return { samples: ms.length, medianMs };
  }

  // ------------------------------------------------------------------ internals

  private railFor(currency: Currency, rail: string | undefined): Rail {
    if (currency === "LTC") {
      if (rail !== undefined && rail !== "onchain") throw new WithdrawalError("bad_request", "LTC withdrawals are on-chain");
      return "onchain";
    }
    if (currency === "XMR") {
      if (rail !== undefined && rail !== "xmr") throw new WithdrawalError("bad_request", "XMR withdrawals use the xmr rail");
      return "xmr";
    }
    if (rail !== "onchain" && rail !== "lightning") throw new WithdrawalError("bad_request", "BTC rail must be lightning or onchain");
    return rail;
  }

  private async feeFor(currency: Currency, rail: Rail): Promise<bigint> {
    if (currency !== "BTC") return WITHDRAWAL_FEE[currency];
    if (rail === "lightning") return 0n;
    if (!this.deps.btcFeeRate) throw new WithdrawalError("unavailable", "BTC fee estimation is not configured");
    let rate: bigint;
    try {
      rate = await this.deps.btcFeeRate();
    } catch {
      throw new WithdrawalError("unavailable", "BTC network fee estimate is unavailable; try again shortly");
    }
    return rate * BTC_PAYOUT_VBYTES;
  }

  private replayed(r: Row, input: WithdrawalRequest): PublicWithdrawal {
    const same = r.currency === input.currency && r.destination === String(input.destination ?? "").trim()
      && (input.amount === undefined || BigInt(r.amount) === input.amount);
    if (!same) throw new WithdrawalError("conflict", "requestId was already used for a different withdrawal");
    return toPublic(r);
  }

  private async isHeld(db: Db, playerRef: string): Promise<boolean> {
    const r = await db.query("SELECT 1 FROM account_holds WHERE player_ref = $1 AND cleared_at IS NULL LIMIT 1", [playerRef]);
    return r.rows.length > 0;
  }

  /** RISKS.md "Withdrawal auto-approval" and "KYC depth". Empty list = auto-approve. */
  private async reviewReasons(db: Db, playerRef: string, currency: Currency, amount: bigint, usdCents: bigint | null): Promise<string[]> {
    const reasons: string[] = [];
    const now = this.clock();

    // Size: 5M sats, or its USD value for LTC/XMR.
    let large = false;
    let eqSats: bigint | null = null;
    if (currency === "BTC") eqSats = amount;
    else {
      const btc = await quoteForSnapshot(db, "BTC", now);
      if (usdCents !== null && btc) eqSats = (usdCents * 100_000_000n) / btc.centsPerMajor;
    }
    if (eqSats === null) reasons.push("price_unavailable");
    else if (eqSats > MANUAL_REVIEW_SATS) large = true;
    if (large) reasons.push("large_withdrawal");

    // 24 h of auto-approved volume (this one included) must stay under the same limit, so splitting doesn't dodge it.
    if (eqSats !== null && !large) {
      const day = await db.query<{ currency: Currency; s: string }>(
        `SELECT currency, coalesce(sum(amount), 0)::text AS s FROM withdrawals
         WHERE player_ref = $1 AND auto_approved AND requested_at > $2::timestamptz - interval '24 hours' GROUP BY currency`,
        [playerRef, now.toISOString()],
      );
      let total = eqSats;
      for (const d of day.rows) {
        if (d.currency === "BTC") total += BigInt(d.s);
        else {
          const q = await quoteForSnapshot(db, d.currency, now);
          const btc = await quoteForSnapshot(db, "BTC", now);
          if (!q || !btc) { total = MANUAL_REVIEW_SATS + 1n; break; }
          total += (usdCentsFor(BigInt(d.s), d.currency, q.centsPerMajor) * 100_000_000n) / btc.centsPerMajor;
        }
      }
      if (total > MANUAL_REVIEW_SATS) reasons.push("daily_auto_limit");
    }

    // KYC tier required by cumulative deposits (XMR counted double), withdrawals and size.
    const dep = await db.query<{ currency: Currency; usd: string; n: string; first: Date | string | null }>(
      `SELECT currency, coalesce(sum(usd_cents), 0)::text AS usd, count(*)::text AS n, min(credited_at) AS first
       FROM deposits WHERE player_ref = $1 AND status = 'credited' GROUP BY currency`,
      [playerRef],
    );
    let depositUsd = 0n;
    let xmrDeposits = false;
    let firstDeposit: Date | null = null;
    for (const d of dep.rows) {
      depositUsd += BigInt(d.usd) * (d.currency === "XMR" ? 2n : 1n);
      if (d.currency === "XMR" && BigInt(d.n) > 0n) xmrDeposits = true;
      if (d.first && (!firstDeposit || new Date(d.first) < firstDeposit)) firstDeposit = new Date(d.first);
    }
    const wd = await db.query<{ usd: string }>(
      `SELECT coalesce(sum(usd_cents), 0)::text AS usd FROM withdrawals WHERE player_ref = $1 AND status NOT IN ('failed', 'rejected', 'cancelled')`,
      [playerRef],
    );
    const withdrawnUsd = BigInt(wd.rows[0]!.usd) + (usdCents ?? 0n);
    let required = 1;
    if (depositUsd >= TIER2_USD_CENTS || withdrawnUsd >= TIER2_USD_CENTS || (xmrDeposits && currency !== "XMR")) required = 2;
    if (depositUsd >= TIER3_USD_CENTS || large) required = 3;
    const tier = await this.deps.kycTier(playerRef);
    if (tier < required) reasons.push(`kyc_tier_${required}_required`);

    // Bonus funds still being wagered.
    const bonus = await db.query<{ b: string | null }>(
      `SELECT (SELECT e.balance_after FROM money_entries e WHERE e.account_id = a.id ORDER BY e.id DESC LIMIT 1)::text AS b
       FROM money_accounts a WHERE a.kind = 'player_bonus' AND a.owner_ref = $1 AND a.currency = $2`,
      [playerRef, currency],
    );
    if (BigInt(bonus.rows[0]?.b ?? "0") > 0n) reasons.push("bonus_wagering_outstanding");

    // New money that hasn't been played through (deposit → withdraw cycling).
    const isNew = !firstDeposit || now.getTime() - firstDeposit.getTime() < NEW_ACCOUNT_MS;
    if (isNew) {
      const deposited = await db.query<{ s: string }>(
        "SELECT coalesce(sum(amount), 0)::text AS s FROM deposits WHERE player_ref = $1 AND currency = $2 AND status = 'credited'",
        [playerRef, currency],
      );
      const wagered = await db.query<{ s: string }>("SELECT coalesce(sum(amount), 0)::text AS s FROM bets WHERE player_ref = $1 AND currency = $2", [playerRef, currency]);
      if (BigInt(wagered.rows[0]!.s) < BigInt(deposited.rows[0]!.s) || !firstDeposit) reasons.push("new_account_low_wagering");
    }
    return reasons;
  }

  private async claim(enabled: RailKey[]): Promise<Row | null> {
    return this.db.transaction(async (tx) => {
      const r = await tx.query<Row>(
        `SELECT ${COLS} FROM withdrawals WHERE status = 'approved' AND (currency || ':' || rail) = ANY($1::text[])
         ORDER BY approved_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [enabled],
      );
      const row = r.rows[0];
      if (!row) return null;
      const at = this.clock().toISOString();
      await tx.query("UPDATE withdrawals SET status = 'sending', sending_at = $2, attempts = attempts + 1, failure = NULL WHERE id = $1", [row.id, at]);
      return { ...row, status: "sending" as const, sending_at: at };
    });
  }

  private async settle(tx: Db, r: Row, result: { txid: string; networkFee: bigint }): Promise<void> {
    const amount = BigInt(r.amount);
    const fee = BigInt(r.fee_charged);
    const legs: Leg[] = [
      { account: { system: "pending_withdrawal" }, amount: -amount },
      { account: { system: "external" }, amount: amount - fee },
    ];
    if (fee > 0n) legs.push({ account: { system: "fees" }, amount: fee });
    const send = await post(tx, { kind: "withdrawal_send", currency: r.currency, idempotencyKey: `wd:send:${r.id}`, ref: r.id, legs, metadata: { txid: result.txid } });
    if (result.networkFee > 0n) {
      await post(tx, {
        kind: "network_fee", currency: r.currency, idempotencyKey: `wd:netfee:${r.id}`, ref: r.id,
        legs: move({ system: "fees" }, { system: "external" }, result.networkFee), metadata: { txid: result.txid },
      });
    }
    await tx.query(
      `UPDATE withdrawals SET status = 'sent', txid = $2, network_fee = $3, settle_tx_id = $4, sent_at = $5, closed_at = $5, failure = NULL WHERE id = $1`,
      [r.id, result.txid, result.networkFee.toString(), send.transactionId.toString(), this.clock().toISOString()],
    );
  }

  private async release(tx: Db, r: Row, status: "failed" | "rejected" | "cancelled", reviewer: string | null, why: string): Promise<void> {
    const rel = await post(tx, {
      kind: "withdrawal_release", currency: r.currency, idempotencyKey: `wd:release:${r.id}`, ref: r.id,
      legs: move({ system: "pending_withdrawal" }, { player: r.player_ref }, BigInt(r.amount)),
    });
    await tx.query(
      `UPDATE withdrawals SET status = $2, release_tx_id = $3, closed_at = $4, failure = $5, reviewed_by = coalesce($6, reviewed_by) WHERE id = $1`,
      [r.id, status, rel.transactionId.toString(), this.clock().toISOString(), why.slice(0, 500), reviewer],
    );
  }

  private async row(db: Db, id: string): Promise<Row | null> {
    return (await db.query<Row>(`SELECT ${COLS} FROM withdrawals WHERE id = $1`, [id])).rows[0] ?? null;
  }

  private async lock(tx: Db, id: string): Promise<Row | null> {
    if (!/^[0-9a-f]{20}$/.test(id)) return null;
    return (await tx.query<Row>(`SELECT ${COLS} FROM withdrawals WHERE id = $1 FOR UPDATE`, [id])).rows[0] ?? null;
  }

  private async byRequest(playerRef: string, requestId: string): Promise<Row | null> {
    return (await this.db.query<Row>(`SELECT ${COLS} FROM withdrawals WHERE player_ref = $1 AND request_id = $2`, [playerRef, requestId])).rows[0] ?? null;
  }
}

/** KYC tier from the player_kyc table (no row = tier 0). */
export function kycTierFromDb(db: Db): (playerRef: string) => Promise<number> {
  return async (playerRef) => {
    const r = await db.query<{ tier: number }>("SELECT tier FROM player_kyc WHERE player_ref = $1", [playerRef]);
    return r.rows[0]?.tier ?? 0;
  };
}
