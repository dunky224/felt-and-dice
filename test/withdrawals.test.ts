import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/index.js";
import { move, MoneyLedger } from "../src/money/ledger.js";
import type { Currency } from "../src/money/units.js";
import { openAlerts } from "../src/ops/alerts.js";
import { p2wpkhAddress } from "../src/wallet/hd.js";
import { SendRejectedError, type RailLookup, type SendResult, type WithdrawalPayment, type WithdrawalRail } from "../src/wallet/payout.js";
import { BTC_PAYOUT_VBYTES, RECONCILE_GRACE_MS, WithdrawalError, WithdrawalService, type RailKey } from "../src/wallet/withdrawals.js";
import { BACKENDS } from "./helpers/db.js";

type Mode = "ok" | "reject" | "retry" | "lost_reply" | "no_reply";

/** In-memory node: remembers what it really sent, so lookups tell the truth. */
class FakeRail implements WithdrawalRail {
  mode: Mode = "ok";
  readonly calls: WithdrawalPayment[] = [];
  readonly sent = new Map<string, SendResult>();
  constructor(private readonly fee = 250n) {}
  async pay(w: WithdrawalPayment): Promise<SendResult> {
    this.calls.push(w);
    if (this.mode === "reject") throw new SendRejectedError(false, "invalid destination");
    if (this.mode === "retry") throw new SendRejectedError(true, "insufficient funds in hot wallet");
    if (this.mode === "no_reply") throw new Error("socket hang up");
    const r = { txid: randomBytes(32).toString("hex"), networkFee: this.fee };
    this.sent.set(w.id, r);
    if (this.mode === "lost_reply") throw new Error("timeout after 30000 ms");
    return r;
  }
  async lookup(w: WithdrawalPayment): Promise<RailLookup> {
    const r = this.sent.get(w.id);
    return r ? { state: "sent", ...r } : { state: "not_found" };
  }
}

const BTC_ADDR = p2wpkhAddress(new Uint8Array(33).fill(2), "BTC", "testnet");
const LTC_ADDR = p2wpkhAddress(new Uint8Array(33).fill(3), "LTC", "testnet");
const XMR_ADDR = "5" + "A".repeat(94);
const INVOICE = "lntb100u1pjqqqqqqpp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsp";

for (const backend of BACKENDS) {
  describe(`withdrawals on ${backend.name}`, () => {
    let db: Database;
    let ledger: MoneyLedger;
    let now = new Date("2026-12-09T12:00:00Z");
    const clock = () => now;
    const rails: Record<RailKey, FakeRail> = {
      "BTC:onchain": new FakeRail(300n), "BTC:lightning": new FakeRail(3n), "LTC:onchain": new FakeRail(20_000n), "XMR:xmr": new FakeRail(30_000_000n),
    };
    const kyc = new Map<string, number>();
    let invoiceAmount = 10_000n;
    let invoiceExpiry = () => new Date(now.getTime() + 3_600_000);
    let svc: WithdrawalService;
    let n = 0;
    const pid = () => `wd_${++n}_${randomBytes(3).toString("hex")}`;
    const rid = () => randomBytes(8).toString("hex");

    /** A credited deposit `hoursAgo` old, with its ledger credit. */
    async function deposit(p: string, amount: bigint, opts: { currency?: Currency; hoursAgo?: number; usdCents?: bigint } = {}) {
      const currency = opts.currency ?? "BTC";
      const txid = randomBytes(32).toString("hex");
      const t = await ledger.postNow({ kind: "deposit", currency, idempotencyKey: `dep:${txid}`, legs: move({ system: "external" }, { player: p }, amount) });
      const at = new Date(now.getTime() - (opts.hoursAgo ?? 48) * 3_600_000).toISOString();
      await db.query(
        `INSERT INTO deposits (currency, rail, txid, vout, player_ref, amount, confirmations, required_confirmations, status, usd_cents, usd_basis, ledger_tx_id, first_seen_at, credited_at)
         VALUES ($1, $2, $3, 0, $4, $5, 6, 1, 'credited', $6, 'live', $7, $8, $8)`,
        [currency, currency === "XMR" ? "xmr" : "onchain", txid, p, amount.toString(), (opts.usdCents ?? 10_000n).toString(), t.transactionId.toString(), at],
      );
    }
    /** A player who passes every auto-approve rule. */
    async function trusted(amount = 1_000_000n, currency: Currency = "BTC") {
      const p = pid();
      kyc.set(p, 1);
      await deposit(p, amount, { currency });
      return p;
    }
    const balance = (p: string, c: Currency = "BTC") => ledger.balance({ player: p }, c);
    const btc = (p: string, amount: bigint, extra: Partial<{ requestId: string; destination: string }> = {}) =>
      svc.request(p, { currency: "BTC", rail: "onchain", destination: extra.destination ?? BTC_ADDR, amount, requestId: extra.requestId ?? rid() });

    beforeAll(async () => {
      db = await backend.open();
      ledger = new MoneyLedger(db);
      // Prices: BTC 100,000 USD, LTC 100 USD, XMR 200 USD (cents per major unit).
      for (const [c, cents] of [["BTC", 10_000_000n], ["LTC", 10_000n], ["XMR", 20_000n]] as const) {
        await db.query("INSERT INTO price_samples (currency, usd_cents_per_major, sampled_at) VALUES ($1, $2, $3)", [c, cents.toString(), now.toISOString()]);
      }
      svc = new WithdrawalService(db, {
        network: "testnet",
        rails,
        invoices: { decode: async () => ({ amountSats: invoiceAmount, paymentHash: "ab".repeat(32), expiresAt: invoiceExpiry() }) },
        btcFeeRate: async () => 4n,
        kycTier: async (p) => kyc.get(p) ?? 0,
        clock,
      });
    });
    afterAll(async () => {
      expect((await ledger.audit()).problems).toEqual([]);
      await db.close();
    });

    // ---------------------------------------------------------------- request

    it("reserves the amount, charges the quoted BTC fee and auto-approves a clean request", async () => {
      const p = await trusted();
      const w = await btc(p, 200_000n);
      expect(w.status).toBe("approved");
      expect(BigInt(w.fee)).toBe(4n * BTC_PAYOUT_VBYTES);
      expect(BigInt(w.netAmount)).toBe(200_000n - 4n * BTC_PAYOUT_VBYTES);
      expect(await balance(p)).toBe(800_000n);
      expect(await ledger.balance({ system: "pending_withdrawal" }, "BTC")).toBeGreaterThanOrEqual(200_000n);
    });

    it("replays the same requestId without reserving twice, and refuses it for a different withdrawal", async () => {
      const p = await trusted();
      const id = rid();
      const a = await btc(p, 100_000n, { requestId: id });
      const b = await btc(p, 100_000n, { requestId: id });
      expect(b.id).toBe(a.id);
      expect(await balance(p)).toBe(900_000n);
      await expect(btc(p, 120_000n, { requestId: id })).rejects.toMatchObject({ code: "conflict" });
      const [x, y] = await Promise.all([btc(p, 60_000n, { requestId: "same-1" }), btc(p, 60_000n, { requestId: "same-1" })]);
      expect(x.id).toBe(y.id);
      expect(await balance(p)).toBe(840_000n);
    });

    it("never overdraws, even with concurrent requests", async () => {
      const p = await trusted(300_000n);
      const results = await Promise.allSettled([btc(p, 200_000n), btc(p, 200_000n), btc(p, 200_000n)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "insufficient_funds" });
      expect(await balance(p)).toBe(100_000n);
    });

    it("validates addresses, networks, rails and minimums before touching money", async () => {
      const p = await trusted();
      const bad: [Parameters<WithdrawalService["request"]>[1], string][] = [
        [{ currency: "BTC", rail: "onchain", destination: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", amount: 100_000n, requestId: rid() }, "bad_request"], // mainnet
        [{ currency: "BTC", rail: "onchain", destination: BTC_ADDR.slice(0, -1) + (BTC_ADDR.endsWith("q") ? "p" : "q"), amount: 100_000n, requestId: rid() }, "bad_request"], // checksum
        [{ currency: "BTC", rail: "onchain", destination: LTC_ADDR, amount: 100_000n, requestId: rid() }, "bad_request"], // other coin
        [{ currency: "BTC", rail: "onchain", destination: BTC_ADDR, amount: 50_000n, requestId: rid() }, "bad_request"], // net below minimum
        [{ currency: "BTC", rail: "teleport", destination: BTC_ADDR, amount: 100_000n, requestId: rid() }, "bad_request"],
        [{ currency: "BTC", destination: BTC_ADDR, amount: 100_000n, requestId: rid() }, "bad_request"], // BTC needs a rail
        [{ currency: "DOGE", destination: BTC_ADDR, amount: 100_000n, requestId: rid() }, "bad_request"],
        [{ currency: "BTC", rail: "onchain", destination: BTC_ADDR, amount: -5n, requestId: rid() }, "bad_request"],
        [{ currency: "BTC", rail: "onchain", destination: BTC_ADDR, amount: 100_000n, requestId: "has spaces" }, "bad_request"],
        [{ currency: "XMR", destination: "4" + "A".repeat(94), amount: 100_000_000_000n, requestId: rid() }, "bad_request"], // mainnet XMR on testnet
        [{ currency: "BTC", rail: "lightning", destination: "lnbc100u1pjqqqqqqpp5qqqq", requestId: rid() }, "bad_request"], // mainnet invoice
      ];
      for (const [req, code] of bad) await expect(svc.request(p, req), JSON.stringify(req, (_, v) => (typeof v === "bigint" ? v.toString() : v))).rejects.toMatchObject({ code });
      expect(await balance(p)).toBe(1_000_000n);
      expect(await svc.list(p)).toEqual([]);
    });

    it("refuses when the balance is too low, and when the account is on hold", async () => {
      const p = await trusted(100_000n);
      await expect(btc(p, 100_001n)).rejects.toMatchObject({ code: "insufficient_funds" });
      await db.query("INSERT INTO account_holds (player_ref, reason) VALUES ($1, 'reorg')", [p]);
      await expect(btc(p, 60_000n)).rejects.toMatchObject({ code: "held" });
      expect(await balance(p)).toBe(100_000n);
    });

    it("Lightning: amount comes from the invoice, capped at 1M sats, no fee charged, expiry checked", async () => {
      const p = await trusted(5_000_000n);
      invoiceAmount = 25_000n;
      const w = await svc.request(p, { currency: "BTC", rail: "lightning", destination: INVOICE, requestId: rid() });
      expect([w.amount, w.fee, w.netAmount, w.status]).toEqual(["25000", "0", "25000", "approved"]);
      await expect(svc.request(p, { currency: "BTC", rail: "lightning", destination: INVOICE, amount: 30_000n, requestId: rid() })).rejects.toMatchObject({ code: "bad_request" });
      invoiceAmount = 1_000_001n;
      await expect(svc.request(p, { currency: "BTC", rail: "lightning", destination: INVOICE, requestId: rid() })).rejects.toThrow(/on-chain/);
      invoiceAmount = 0n;
      await expect(svc.request(p, { currency: "BTC", rail: "lightning", destination: INVOICE, requestId: rid() })).rejects.toThrow(/amount/);
      invoiceAmount = 20_000n;
      const saved = invoiceExpiry;
      invoiceExpiry = () => new Date(now.getTime() + 5 * 60_000);
      await expect(svc.request(p, { currency: "BTC", rail: "lightning", destination: INVOICE, requestId: rid() })).rejects.toThrow(/expires/);
      invoiceExpiry = saved;
    });

    it("LTC and XMR charge the flat fee", async () => {
      const p = pid();
      kyc.set(p, 2);
      await deposit(p, 100_000_000n, { currency: "LTC" });
      await deposit(p, 1_000_000_000_000n, { currency: "XMR" });
      const l = await svc.request(p, { currency: "LTC", destination: LTC_ADDR, amount: 10_000_000n, requestId: rid() });
      expect([l.rail, l.fee, l.netAmount]).toEqual(["onchain", "100000", "9900000"]);
      const x = await svc.request(p, { currency: "XMR", destination: XMR_ADDR, amount: 100_000_000_000n, requestId: rid() });
      expect([x.rail, x.fee, x.netAmount]).toEqual(["xmr", "500000000", "99500000000"]);
    });

    // ---------------------------------------------------------------- review rules

    it("routes to manual review with the reasons that apply", async () => {
      const reasons = async (p: string, amount: bigint, currency: Currency = "BTC") => {
        const w = currency === "BTC" ? await btc(p, amount) : await svc.request(p, { currency, destination: currency === "LTC" ? LTC_ADDR : XMR_ADDR, amount, requestId: rid() });
        return (await svc.get(w.id))!.reviewReasons;
      };
      // No KYC record.
      const none = pid();
      await deposit(none, 1_000_000n);
      expect(await reasons(none, 100_000n)).toEqual(["kyc_tier_1_required"]);
      // Above 5M sats: tier 3 and a human, whatever the tier.
      const big = await trusted(20_000_000n);
      kyc.set(big, 3);
      expect(await reasons(big, 6_000_000n)).toEqual(["large_withdrawal"]);
      kyc.set(big, 2);
      expect(await reasons(big, 6_000_000n)).toEqual(["large_withdrawal", "kyc_tier_3_required"]);
      // Same rule for LTC by USD value: 6M sats = 6,000 USD = 60 LTC.
      const ltc = await trusted(10_000_000_000n, "LTC");
      kyc.set(ltc, 3);
      expect(await reasons(ltc, 6_100_000_000n, "LTC")).toEqual(["large_withdrawal"]);
      // Splitting doesn't dodge it: 24 h of auto-approved volume counts.
      const split = await trusted(20_000_000n);
      kyc.set(split, 2); // 3,000 USD out passes the 2,000 USD tier-2 line on its own
      expect(await reasons(split, 3_000_000n)).toEqual([]);
      expect(await reasons(split, 2_500_000n)).toEqual(["daily_auto_limit"]);
      // Cumulative deposits ≥ 2,000 USD need tier 2; XMR deposits count double.
      const whale = pid();
      kyc.set(whale, 1);
      await deposit(whale, 1_000_000n, { usdCents: 150_000n });
      await deposit(whale, 1_000_000_000_000n, { currency: "XMR", usdCents: 60_000n });
      expect(await reasons(whale, 100_000n)).toEqual(["kyc_tier_2_required"]);
      kyc.set(whale, 2);
      expect(await reasons(whale, 100_000n)).toEqual([]);
      // XMR in, BTC out needs tier 2 even when small.
      const swap = pid();
      kyc.set(swap, 1);
      await deposit(swap, 1_000_000n);
      await deposit(swap, 100_000_000_000n, { currency: "XMR", usdCents: 2_000n });
      expect(await reasons(swap, 100_000n)).toEqual(["kyc_tier_2_required"]);
      expect(await reasons(swap, 20_000_000_000n, "XMR")).toEqual([]);
      // Bonus funds outstanding.
      const bonus = await trusted();
      await ledger.postNow({ kind: "bonus_grant", currency: "BTC", idempotencyKey: `bonus:${bonus}`, legs: move({ system: "bonus_pool" }, { playerBonus: bonus }, 10_000n) });
      expect(await reasons(bonus, 100_000n)).toEqual(["bonus_wagering_outstanding"]);
    });

    it("a deposit under 24 h old must be wagered 1x before auto-approval", async () => {
      const p = pid();
      kyc.set(p, 1);
      await deposit(p, 1_000_000n, { hoursAgo: 2 });
      const first = await btc(p, 100_000n);
      expect((await svc.get(first.id))!.reviewReasons).toEqual(["new_account_low_wagering"]);
      // After 24 h the same request is clean.
      now = new Date(now.getTime() + 23 * 3_600_000);
      const later = await btc(p, 100_000n);
      expect(later.status).toBe("approved");
      now = new Date(now.getTime() - 23 * 3_600_000);
    });

    it("approve, reject and cancel move money exactly once", async () => {
      const p = pid();
      await deposit(p, 1_000_000n);
      const a = await btc(p, 100_000n);
      const b = await btc(p, 100_000n);
      const c = await btc(p, 100_000n);
      expect([a.status, b.status, c.status]).toEqual(["pending_review", "pending_review", "pending_review"]);
      expect(await balance(p)).toBe(700_000n);
      expect((await svc.approve(a.id, "ops-1")).status).toBe("approved");
      await expect(svc.approve(a.id, "ops-1")).rejects.toMatchObject({ code: "conflict" });
      expect((await svc.reject(b.id, "ops-1", "documents needed")).status).toBe("rejected");
      await expect(svc.reject(b.id, "ops-1", "again")).rejects.toMatchObject({ code: "conflict" });
      expect(await balance(p)).toBe(800_000n);
      await expect(svc.cancel("someone-else", c.id)).rejects.toMatchObject({ code: "not_found" });
      expect((await svc.cancel(p, c.id)).status).toBe("cancelled");
      await expect(svc.cancel(p, c.id)).rejects.toMatchObject({ code: "conflict" });
      expect(await balance(p)).toBe(900_000n);
      // A hold placed after the request blocks approval.
      const d = await btc(p, 100_000n);
      await db.query("INSERT INTO account_holds (player_ref, reason) VALUES ($1, 'aml')", [p]);
      await expect(svc.approve(d.id, "ops-1")).rejects.toMatchObject({ code: "held" });
    });

    // ---------------------------------------------------------------- send worker

    const drain = async () => {
      let total = 0;
      for (let i = 0; i < 50; i++) {
        const k = await svc.processApproved(100);
        total += k;
        if (k === 0) break;
      }
      return total;
    };

    it("sends approved withdrawals and posts the send, our fee and the network fee", async () => {
      await drain();
      const p = await trusted();
      const fees0 = await ledger.balance({ system: "fees" }, "BTC");
      const ext0 = await ledger.balance({ system: "external" }, "BTC");
      const w = await btc(p, 200_000n);
      expect(await svc.processApproved()).toBe(1);
      const done = (await svc.get(w.id))!;
      expect(done.status).toBe("sent");
      expect(done.txid).toMatch(/^[0-9a-f]{64}$/);
      expect(done.networkFee).toBe("300");
      expect(rails["BTC:onchain"].calls.at(-1)).toMatchObject({ id: w.id, destination: BTC_ADDR, amount: 200_000n - 564n });
      expect(await ledger.balance({ system: "fees" }, "BTC")).toBe(fees0 + 564n - 300n);
      expect(await ledger.balance({ system: "external" }, "BTC")).toBe(ext0 + 200_000n - 564n + 300n);
      // Nothing left to do, nothing sent twice.
      expect(await svc.processApproved()).toBe(0);
      expect(rails["BTC:onchain"].calls.filter((c) => c.id === w.id)).toHaveLength(1);
      await expect(svc.cancel(p, w.id)).rejects.toMatchObject({ code: "conflict" });
    });

    it("two workers at once never pay the same withdrawal twice", async () => {
      await drain();
      const p = await trusted(5_000_000n);
      const ids = [];
      for (let i = 0; i < 6; i++) ids.push((await btc(p, 100_000n)).id);
      const before = rails["BTC:onchain"].calls.length;
      const [a, b] = await Promise.all([svc.processApproved(10), svc.processApproved(10)]);
      expect(a + b).toBe(6);
      const paid = rails["BTC:onchain"].calls.slice(before).map((c) => c.id);
      expect(new Set(paid).size).toBe(paid.length);
      expect([...paid].sort()).toEqual([...ids].sort());
    });

    it("a definite refusal returns the funds; a temporary one waits for the hot wallet", async () => {
      await drain();
      const rail = rails["BTC:onchain"];
      const p = await trusted();
      const w = await btc(p, 100_000n);
      rail.mode = "reject";
      await svc.processApproved();
      expect((await svc.get(w.id))!).toMatchObject({ status: "failed", failure: "invalid destination" });
      expect(await balance(p)).toBe(1_000_000n);

      const v = await btc(p, 100_000n);
      rail.mode = "retry";
      expect(await svc.processApproved()).toBe(0);
      expect((await svc.get(v.id))!.status).toBe("approved");
      expect(await balance(p)).toBe(900_000n);
      expect((await openAlerts(db)).map((a) => a.key)).toContain("hot_wallet_refused:BTC:onchain");
      rail.mode = "ok";
      expect(await svc.processApproved()).toBe(1);
      expect((await svc.get(v.id))!.status).toBe("sent");
      expect((await openAlerts(db)).map((a) => a.key)).not.toContain("hot_wallet_refused:BTC:onchain");
    });

    it("an unknown outcome is never re-sent; reconcile finds the payment on the node", async () => {
      await drain();
      const rail = rails["BTC:onchain"];
      const p = await trusted();
      const w = await btc(p, 100_000n);
      rail.mode = "lost_reply"; // broadcast happened, the reply was lost
      await svc.processApproved();
      rail.mode = "ok";
      expect((await svc.get(w.id))!.status).toBe("sending");
      // Workers keep running: the withdrawal must not be picked up again.
      await svc.processApproved();
      expect(rail.calls.filter((c) => c.id === w.id)).toHaveLength(1);
      // Inside the grace period reconcile leaves it alone.
      expect(await svc.reconcile()).toEqual({ settled: 0, failed: 0, escalated: 0 });
      now = new Date(now.getTime() + RECONCILE_GRACE_MS + 1_000);
      expect((await svc.reconcile()).settled).toBe(1);
      const done = (await svc.get(w.id))!;
      expect(done.status).toBe("sent");
      expect(done.txid).toBe(rail.sent.get(w.id)!.txid);
      expect(await balance(p)).toBe(900_000n);
    });

    it("an unknown outcome the node can't find goes to a human, who settles it either way", async () => {
      await drain();
      const rail = rails["BTC:onchain"];
      const p = await trusted();
      const lost = await btc(p, 100_000n);
      const real = await btc(p, 100_000n);
      rail.mode = "no_reply";
      await svc.processApproved();
      rail.mode = "ok";
      now = new Date(now.getTime() + RECONCILE_GRACE_MS + 1_000);
      expect((await svc.reconcile()).escalated).toBe(2);
      expect((await svc.get(lost.id))!.status).toBe("needs_reconcile");
      const keys = (await openAlerts(db)).map((a) => a.key);
      expect(keys).toEqual(expect.arrayContaining([`withdrawal_reconcile:${lost.id}`, `withdrawal_reconcile:${real.id}`]));
      // Still never re-sent automatically, and the money stays reserved.
      await svc.processApproved();
      expect(rail.calls.filter((c) => c.id === lost.id)).toHaveLength(1);
      expect(await balance(p)).toBe(800_000n);
      // Operator: one was not sent, the other was found on a block explorer.
      await svc.resolveNotSent(real.id, "ops-2");
      await expect(svc.resolveNotSent(real.id, "ops-2")).rejects.toMatchObject({ code: "conflict" });
      expect((await svc.get(real.id))!.status).toBe("failed");
      expect((await svc.resolveSent(lost.id, "ops-2", "f".repeat(64), 280n)).status).toBe("sent");
      expect(await balance(p)).toBe(900_000n);
      const left = (await openAlerts(db)).map((a) => a.key);
      expect(left).not.toContain(`withdrawal_reconcile:${lost.id}`);
      expect(left).not.toContain(`withdrawal_reconcile:${real.id}`);
    });

    it("alerts when the median auto-approved withdrawal takes over 60 s", async () => {
      await drain();
      const p = await trusted(5_000_000n);
      for (let i = 0; i < 5; i++) await btc(p, 100_000n);
      now = new Date(now.getTime() + 90_000);
      await drain();
      const r = await svc.checkLatency(60_000);
      expect(r.samples).toBeGreaterThanOrEqual(5);
      expect(r.medianMs).toBeGreaterThan(60_000);
      expect((await openAlerts(db)).map((a) => a.key)).toContain("withdrawal_latency");
      for (let i = 0; i < 5; i++) await btc(p, 100_000n);
      now = new Date(now.getTime() + 1_000);
      await drain();
      const fast = await svc.checkLatency(30_000);
      expect(fast.medianMs).toBeLessThanOrEqual(60_000);
      expect((await openAlerts(db)).map((a) => a.key)).not.toContain("withdrawal_latency");
    });

    it("rails that aren't configured refuse requests", async () => {
      const bare = new WithdrawalService(db, { network: "testnet", rails: {}, kycTier: async () => 3, clock });
      const p = await trusted();
      await expect(bare.request(p, { currency: "BTC", rail: "onchain", destination: BTC_ADDR, amount: 100_000n, requestId: rid() })).rejects.toBeInstanceOf(WithdrawalError);
      expect(await balance(p)).toBe(1_000_000n);
    });
  });
}
