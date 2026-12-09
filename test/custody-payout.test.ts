import { randomBytes } from "node:crypto";
import { base58check } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/index.js";
import { move, MoneyLedger } from "../src/money/ledger.js";
import type { Currency } from "../src/money/units.js";
import { openAlerts } from "../src/ops/alerts.js";
import { CUSTODY_COOLDOWN_MS, CustodyManager, FLOAT_FLOOR, p95Hourly, splitOutputs, XMR_REFILL_EVERY_MS } from "../src/wallet/custody.js";
import { p2wpkhAddress } from "../src/wallet/hd.js";
import {
  coinNumberToMinor, CoreHotWallet, CoreRpc, lightningFeeLimit, LndPayout, MoneroHotWallet, SendRejectedError,
  type HotWallet, type LookupHint, type Output, type RailLookup, type SendResult,
} from "../src/wallet/payout.js";
import { isLightningInvoiceForNetwork, isValidWithdrawalAddress } from "../src/wallet/withdrawal-address.js";
import { BACKENDS } from "./helpers/db.js";

// ------------------------------------------------------------------ address validation

describe("withdrawal address validation", () => {
  const b58 = base58check(sha256);
  const legacy = (version: number) => b58.encode(Uint8Array.from([version, ...new Uint8Array(20).fill(7)]));

  it("accepts BIP173/BIP350 vectors and legacy addresses on the right network only", () => {
    const ok: [Currency, "mainnet" | "testnet" | "regtest", string][] = [
      ["BTC", "mainnet", "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4"],
      ["BTC", "mainnet", "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3"],
      ["BTC", "mainnet", "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0"],
      ["BTC", "mainnet", "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2"],
      ["BTC", "mainnet", "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy"],
      ["BTC", "testnet", "tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7"],
      ["BTC", "testnet", legacy(0x6f)],
      ["BTC", "regtest", p2wpkhAddress(new Uint8Array(33).fill(2), "BTC", "regtest")],
      ["LTC", "mainnet", p2wpkhAddress(new Uint8Array(33).fill(2), "LTC", "mainnet")],
      ["LTC", "mainnet", legacy(0x30)],
      ["LTC", "mainnet", legacy(0x32)],
      ["LTC", "testnet", legacy(0x3a)],
      ["XMR", "mainnet", "4" + "B".repeat(94)],
      ["XMR", "testnet", "5" + "B".repeat(94)],
      ["XMR", "mainnet", "4" + "B".repeat(105)],
    ];
    for (const [c, n, a] of ok) expect(isValidWithdrawalAddress(c, n, a), `${c} ${n} ${a}`).toBe(true);
  });

  it("rejects bad checksums, wrong versions, wrong networks and wrong coins", () => {
    const bad: [Currency, "mainnet" | "testnet", string][] = [
      ["BTC", "mainnet", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5"], // checksum
      ["BTC", "mainnet", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh"], // v0 with a bech32m checksum (BIP350)
      ["BTC", "mainnet", "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd"], // v1 with a bech32 checksum
      ["BTC", "mainnet", "BC1QW508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"], // mixed case
      ["BTC", "mainnet", "bc1zw508d6qejxtdg4y5r3zarvaryvaxxpcs"], // future witness version: not yet allowed
      ["BTC", "testnet", "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4"], // mainnet on testnet
      ["BTC", "mainnet", "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN3"], // base58 checksum
      ["BTC", "mainnet", legacy(0x30)], // LTC version
      ["LTC", "mainnet", "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4"],
      ["XMR", "mainnet", "5" + "B".repeat(94)], // stagenet prefix on mainnet
      ["XMR", "mainnet", "4" + "B".repeat(93)],
      ["XMR", "mainnet", "4" + "0".repeat(94)], // 0 is not in the alphabet
      ["BTC", "mainnet", " 1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2"],
      ["BTC", "mainnet", ""],
    ];
    for (const [c, n, a] of bad) expect(isValidWithdrawalAddress(c, n, a), `${c} ${n} ${a}`).toBe(false);
  });

  it("matches Lightning invoice prefixes to networks (regtest before mainnet)", () => {
    expect(isLightningInvoiceForNetwork("lnbc2500u1pvjluezpp5qqqsyq", "mainnet")).toBe(true);
    expect(isLightningInvoiceForNetwork("lnbcrt2500u1pvjluezpp5qqqsyq", "mainnet")).toBe(false);
    expect(isLightningInvoiceForNetwork("lnbcrt2500u1pvjluezpp5qqqsyq", "regtest")).toBe(true);
    expect(isLightningInvoiceForNetwork("lntb2500u1pvjluezpp5qqqsyq", "testnet")).toBe(true);
    expect(isLightningInvoiceForNetwork("lntb2500u1pvjluezpp5qqqsyq", "mainnet")).toBe(false);
    expect(isLightningInvoiceForNetwork("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "mainnet")).toBe(false);
  });
});

// ------------------------------------------------------------------ node adapters (mocked HTTP)

type Handler = (url: string, body: Record<string, unknown> | null) => { status?: number; json?: unknown; text?: string };
function mockFetch(handler: Handler): { fetch: typeof fetch; requests: { url: string; body: Record<string, unknown> | null; headers: Record<string, string> }[] } {
  const requests: { url: string; body: Record<string, unknown> | null; headers: Record<string, string> }[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    requests.push({ url, body, headers: (init?.headers ?? {}) as Record<string, string> });
    const r = handler(url, body);
    if (r.text !== undefined) return new Response(r.text, { status: r.status ?? 200 });
    return new Response(r.json === undefined ? "" : JSON.stringify(r.json), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: f, requests };
}

describe("Bitcoin Core hot wallet", () => {
  const core = (h: Handler) => {
    const m = mockFetch(h);
    return { wallet: new CoreHotWallet("BTC", new CoreRpc("http://core:8332/wallet/hot", { user: "u", pass: "p" }, m.fetch)), requests: m.requests };
  };

  it("converts node numbers to sats exactly", () => {
    expect(coinNumberToMinor(0.00012345, "BTC")).toBe(12_345n);
    expect(coinNumberToMinor(-0.0000141, "BTC")).toBe(-1_410n);
    expect(coinNumberToMinor(20_999_999.99999999, "BTC")).toBe(2_099_999_999_999_999n);
    expect(coinNumberToMinor(0.1 + 0.2, "BTC")).toBe(30_000_000n);
    expect(() => coinNumberToMinor("1", "BTC")).toThrow();
    expect(() => coinNumberToMinor(Number.NaN, "BTC")).toThrow();
  });

  it("sends with amounts as decimal strings, the reference as comment, and reads the fee", async () => {
    const { wallet, requests } = core((_u, b) =>
      b!.method === "sendmany" ? { json: { result: "aa".repeat(32), error: null } } : { json: { result: { fee: -0.0000141 }, error: null } });
    const r = await wallet.send([{ address: "tb1qexample", amount: 123_456n }], "wd123");
    expect(r).toEqual({ txid: "aa".repeat(32), networkFee: 1_410n });
    const params = requests[0]!.body!.params as Record<string, unknown>;
    expect(params.amounts).toEqual({ tb1qexample: "0.00123456" });
    expect(params.comment).toBe("wd123");
    expect(requests[0]!.headers.authorization).toBe(`Basic ${Buffer.from("u:p").toString("base64")}`);
  });

  it("classifies refusals: insufficient funds is temporary, a bad address is final, transport errors are unknown", async () => {
    const err = (code: number) => core(() => ({ status: 500, json: { result: null, error: { code, message: `code ${code}` } } })).wallet;
    await expect(err(-6).send([{ address: "a", amount: 1n }], "x")).rejects.toMatchObject({ name: "SendRejectedError", retryable: true });
    await expect(err(-5).send([{ address: "a", amount: 1n }], "x")).rejects.toMatchObject({ name: "SendRejectedError", retryable: false });
    const down = new CoreHotWallet("BTC", new CoreRpc("http://core", { user: "u", pass: "p" }, (async () => { throw new TypeError("fetch failed"); }) as typeof fetch));
    const e1 = await down.send([{ address: "a", amount: 1n }], "x").catch((e: unknown) => e);
    expect(e1).not.toBeInstanceOf(SendRejectedError);
    const html = core(() => ({ status: 502, text: "<html>bad gateway</html>" })).wallet;
    const e2 = await html.send([{ address: "a", amount: 1n }], "x").catch((e: unknown) => e);
    expect(e2).toBeInstanceOf(Error);
    expect(e2).not.toBeInstanceOf(SendRejectedError);
  });

  it("quotes the fee rate in sat/vB, rounded up, and refuses when the node has no estimate", async () => {
    expect(await core(() => ({ json: { result: { feerate: 0.00012001 }, error: null } })).wallet.feeRateSatPerVb()).toBe(13n);
    expect(await core(() => ({ json: { result: { feerate: 0.000001 }, error: null } })).wallet.feeRateSatPerVb()).toBe(1n);
    await expect(core(() => ({ json: { result: { errors: ["Insufficient data"] }, error: null } })).wallet.feeRateSatPerVb()).rejects.toThrow(/unavailable/);
  });

  it("finds an interrupted send by its comment", async () => {
    const { wallet } = core((_u, b) => b!.method === "listtransactions"
      ? { json: { result: [{ txid: "bb".repeat(32), category: "send", comment: "wd9", amount: -0.001, confirmations: 0 }, { txid: "cc".repeat(32), category: "receive", amount: 1, confirmations: 3 }], error: null } }
      : { json: { result: { fee: -0.000005 }, error: null } });
    const hint: LookupHint = { outputs: [], since: new Date() };
    expect(await wallet.lookup("wd9", hint)).toEqual({ state: "sent", txid: "bb".repeat(32), networkFee: 500n });
    expect(await wallet.lookup("wd10", hint)).toEqual({ state: "not_found" });
  });
});

describe("LND payouts", () => {
  const lnd = (h: Handler) => new LndPayout("https://lnd:8080", "abcd", mockFetch(h).fetch);
  const w = { id: "w1", destination: "lntb1u1pqqqq", amount: 50_000n, sendingAt: new Date() };

  it("pays with a fee limit of 0.5% (min 10 sats) and returns the hash and routing fee", async () => {
    expect(lightningFeeLimit(1_000n)).toBe(10n);
    expect(lightningFeeLimit(1_000_000n)).toBe(5_000n);
    const hash = Buffer.from("ab".repeat(32), "hex").toString("base64");
    let sent: Record<string, unknown> | null = null;
    const r = await lnd((_u, b) => ((sent = b), { json: { payment_error: "", payment_hash: hash, payment_route: { total_fees: "7" } } })).pay(w);
    expect(r).toEqual({ txid: "ab".repeat(32), networkFee: 7n });
    expect(sent).toMatchObject({ payment_request: "lntb1u1pqqqq", fee_limit: { fixed: "250" } });
  });

  it("classifies payment errors", async () => {
    await expect(lnd(() => ({ json: { payment_error: "unable to find a path to destination" } })).pay(w)).rejects.toMatchObject({ retryable: false });
    await expect(lnd(() => ({ json: { payment_error: "insufficient local balance" } })).pay(w)).rejects.toMatchObject({ retryable: true });
    const paid = await lnd(() => ({ json: { payment_error: "invoice is already paid" } })).pay(w).catch((e: unknown) => e);
    expect(paid).not.toBeInstanceOf(SendRejectedError);
    const down = await lnd(() => ({ status: 503, json: {} })).pay(w).catch((e: unknown) => e);
    expect(down).not.toBeInstanceOf(SendRejectedError);
  });

  it("looks a payment up by its hash", async () => {
    const decode = { num_msat: "50000000", payment_hash: "cd".repeat(32), timestamp: "1700000000", expiry: "3600" };
    const track = (line: unknown, status = 200) => lnd((u) => (u.includes("/payreq/") ? { json: decode } : { status, text: JSON.stringify(line) + "\n" }));
    expect(await track({ result: { status: "SUCCEEDED", fee_sat: "4" } }).lookup(w)).toEqual({ state: "sent", txid: "cd".repeat(32), networkFee: 4n });
    expect(await track({ result: { status: "FAILED" } }).lookup(w)).toEqual({ state: "failed" });
    expect(await track({ result: { status: "IN_FLIGHT" } }).lookup(w)).toEqual({ state: "pending" });
    expect(await track({ error: { message: "payment isn't initiated" } }, 404).lookup(w)).toEqual({ state: "not_found" });
  });

  it("decodes invoices and refuses sub-sat amounts", async () => {
    const d = await lnd(() => ({ json: { num_msat: "25000000", payment_hash: "ef".repeat(32), timestamp: "1700000000", expiry: "600" } })).decode("lntb");
    expect(d).toEqual({ amountSats: 25_000n, paymentHash: "ef".repeat(32), expiresAt: new Date(1_700_000_600_000) });
    await expect(lnd(() => ({ json: { num_msat: "1500", payment_hash: "", timestamp: "0", expiry: "0" } })).decode("lntb")).rejects.toThrow(/whole sats/);
  });
});

describe("Monero hot wallet", () => {
  const xmr = (h: Handler) => new MoneroHotWallet("http://xmr:18083", undefined, mockFetch(h).fetch);

  it("transfers, classifies errors and refuses amounts a JSON number can't hold", async () => {
    expect(await xmr(() => ({ json: { result: { tx_hash: "aa".repeat(32), fee: 30_000_000 } } })).send([{ address: "5x", amount: 10n ** 11n }], "r"))
      .toEqual({ txid: "aa".repeat(32), networkFee: 30_000_000n });
    await expect(xmr(() => ({ json: { error: { code: -4, message: "not enough unlocked money" } } })).send([{ address: "5x", amount: 1n }], "r")).rejects.toMatchObject({ retryable: true });
    await expect(xmr(() => ({ json: { error: { code: -2, message: "WALLET_RPC_ERROR_CODE_WRONG_ADDRESS: invalid address" } } })).send([{ address: "5x", amount: 1n }], "r")).rejects.toMatchObject({ retryable: false });
    await expect(xmr(() => ({ json: {} })).send([{ address: "5x", amount: 2n ** 60n }], "r")).rejects.toMatchObject({ retryable: false });
  });

  it("matches an interrupted transfer by destinations, only when exactly one matches", async () => {
    const since = new Date(1_700_000_000_000);
    const t = (txid: string) => ({ txid, fee: 9, timestamp: 1_700_000_010, destinations: [{ address: "5dest", amount: 1_000 }] });
    const hint: LookupHint = { outputs: [{ address: "5dest", amount: 1_000n }], since };
    expect(await xmr(() => ({ json: { result: { out: [t("a1")] } } })).lookup("r", hint)).toEqual({ state: "sent", txid: "a1", networkFee: 9n });
    expect(await xmr(() => ({ json: { result: { out: [t("a1")], pending: [t("a2")] } } })).lookup("r", hint)).toEqual({ state: "pending" });
    expect(await xmr(() => ({ json: { result: { failed: [t("a3")] } } })).lookup("r", hint)).toEqual({ state: "failed" });
    expect(await xmr(() => ({ json: { result: {} } })).lookup("r", hint)).toEqual({ state: "not_found" });
  });
});

// ------------------------------------------------------------------ custody (hot float)

class FakeWallet implements HotWallet {
  balance = 0n;
  mode: "ok" | "refuse" | "lost" = "ok";
  readonly sends: { outputs: Output[]; ref: string }[] = [];
  constructor(public readonly currency: Currency, private readonly address: string, private readonly peers: Map<string, FakeWallet>) {
    peers.set(address, this);
  }
  async spendableBalance() { return this.balance; }
  async receiveAddress() { return this.address; }
  async send(outputs: Output[], ref: string): Promise<SendResult> {
    if (this.mode === "refuse") throw new SendRejectedError(true, "not enough funds");
    if (this.mode === "lost") throw new Error("timeout");
    this.sends.push({ outputs, ref });
    for (const o of outputs) {
      this.balance -= o.amount;
      const to = this.peers.get(o.address);
      if (to) to.balance += o.amount;
    }
    this.balance -= 1_000n;
    return { txid: randomBytes(32).toString("hex"), networkFee: 1_000n };
  }
  async lookup(): Promise<RailLookup> { return { state: "not_found" }; }
}

describe("hot float maths", () => {
  it("p95 counts empty hours as zero", () => {
    expect(p95Hourly([])).toBe(0n);
    expect(p95Hourly([5n, 10n])).toBe(0n); // 2 busy hours out of 168 is under 5%
    const busy = Array.from({ length: 168 }, (_, i) => BigInt(i + 1));
    expect(p95Hourly(busy)).toBe(160n); // ceil(0.95 × 168) = 160th smallest
  });

  it("splits refills into equal outputs, remainder on the first", () => {
    const o = splitOutputs("5x", 1_000_003n, 8);
    expect(o).toHaveLength(8);
    expect(o.reduce((a, x) => a + x.amount, 0n)).toBe(1_000_003n);
    expect(o[0]!.amount).toBe(125_003n);
    expect(o[7]!.amount).toBe(125_000n);
  });
});

for (const backend of BACKENDS) {
  describe(`custody on ${backend.name}`, () => {
    let db: Database;
    let now = new Date("2026-12-09T12:00:00Z");
    const peers = new Map<string, FakeWallet>();
    const hot = { BTC: new FakeWallet("BTC", "hot-btc", peers), XMR: new FakeWallet("XMR", "hot-xmr", peers), LTC: new FakeWallet("LTC", "hot-ltc", peers) };
    const warm = { BTC: new FakeWallet("BTC", "warm-btc", peers), XMR: new FakeWallet("XMR", "warm-xmr", peers) };
    let coldN = 0;
    let custody: CustodyManager;

    beforeAll(async () => {
      db = await backend.open();
      custody = new CustodyManager(db, {
        BTC: { hot: hot.BTC, warm: warm.BTC, coldAddress: async () => `cold-btc-${coldN++}` },
        XMR: { hot: hot.XMR, warm: warm.XMR, coldAddress: async () => "cold-xmr" },
        LTC: { hot: hot.LTC, coldAddress: async () => `cold-ltc-${coldN++}` },
      }, () => now);
    });
    afterAll(async () => {
      expect((await new MoneyLedger(db).audit()).problems).toEqual([]);
      await db.close();
    });
    const later = (ms: number) => { now = new Date(now.getTime() + ms); };

    it("the cap is the floor until withdrawal history says more", async () => {
      expect(await custody.floatCap("BTC")).toBe(FLOAT_FLOOR.BTC);
      // 10 BTC sent in each of 168 hours → p95 = 10 BTC → cap 20 BTC.
      for (let h = 0; h < 168; h++) {
        const id = randomBytes(10).toString("hex");
        const t = new Date(now.getTime() - h * 3_600_000 - 60_000).toISOString();
        const tx = await new MoneyLedger(db).postNow({ kind: "house_adjustment", currency: "BTC", idempotencyKey: `hist:${id}`, legs: move({ system: "external" }, { system: "house" }, 1n) });
        await db.query(
          `INSERT INTO withdrawals (id, player_ref, request_id, currency, rail, destination, amount, fee_charged, net_amount, status, reserve_tx_id, settle_tx_id, requested_at, sent_at)
           VALUES ($1, 'hist', $1, 'BTC', 'onchain', 'x', 1000000000, 0, 1000000000, 'sent', $2, $2, $3, $3)`,
          [id, tx.transactionId.toString(), t],
        );
      }
      expect(await custody.floatCap("BTC")).toBe(20n * 100_000_000n);
    }, 60_000);

    it("sweeps the excess above the cap to a fresh cold address, then cools down", async () => {
      hot.BTC.balance = 25n * 100_000_000n;
      const a = await custody.tick("BTC");
      expect(a).toMatchObject({ action: "sweep", amount: 10n * 100_000_000n }); // down to 75% of 20 BTC
      expect(hot.BTC.sends.at(-1)!.outputs[0]!.address).toMatch(/^cold-btc-/);
      const fees = await new MoneyLedger(db).balance({ system: "fees" }, "BTC");
      expect(fees).toBe(-1_000n);
      hot.BTC.balance = 25n * 100_000_000n;
      expect((await custody.tick("BTC")).action).toBe("none"); // cooldown
      later(CUSTODY_COOLDOWN_MS + 1);
      expect((await custody.tick("BTC")).action).toBe("sweep");
    });

    it("refills from the warm wallet below half the cap", async () => {
      later(CUSTODY_COOLDOWN_MS + 1);
      hot.BTC.balance = 9n * 100_000_000n; // under 10 BTC
      warm.BTC.balance = 100n * 100_000_000n;
      const a = await custody.tick("BTC");
      expect(a).toMatchObject({ action: "refill", amount: 6n * 100_000_000n });
      expect(hot.BTC.balance).toBe(15n * 100_000_000n);
    });

    it("without a warm wallet it alerts for a refill from cold, and clears the alert once refilled", async () => {
      hot.LTC.balance = 1n;
      const a = await custody.tick("LTC");
      expect(a.action).toBe("alert");
      expect((await openAlerts(db)).map((x) => x.key)).toContain("hot_low:LTC");
      hot.LTC.balance = FLOAT_FLOOR.LTC;
      expect((await custody.tick("LTC")).action).toBe("none");
      expect((await openAlerts(db)).map((x) => x.key)).not.toContain("hot_low:LTC");
    });

    it("XMR refills in 8 outputs, and every 2 h when below target even if not low", async () => {
      hot.XMR.balance = 0n;
      warm.XMR.balance = 100n * 10n ** 12n;
      const a = await custody.tick("XMR");
      expect(a.action).toBe("refill");
      const outs = warm.XMR.sends.at(-1)!.outputs;
      expect(outs).toHaveLength(8);
      expect(outs.every((o) => o.address === "hot-xmr")).toBe(true);
      expect(hot.XMR.balance).toBe((FLOAT_FLOOR.XMR * 3n) / 4n);
      // Spend a little: above half the cap, but below target.
      hot.XMR.balance -= 10n ** 11n;
      later(CUSTODY_COOLDOWN_MS + 1);
      expect((await custody.tick("XMR")).action).toBe("none");
      later(XMR_REFILL_EVERY_MS);
      expect((await custody.tick("XMR")).action).toBe("refill");
    });

    it("a refused refill alerts; an unknown custody send blocks the currency until resolved", async () => {
      later(XMR_REFILL_EVERY_MS + CUSTODY_COOLDOWN_MS);
      hot.BTC.balance = 0n;
      warm.BTC.mode = "refuse";
      expect(await custody.tick("BTC")).toMatchObject({ action: "alert" });
      expect((await db.query("SELECT 1 FROM custody_transfers WHERE txid IS NULL")).rows).toHaveLength(0);
      warm.BTC.mode = "lost";
      await expect(custody.tick("BTC")).rejects.toThrow(/timeout/);
      later(CUSTODY_COOLDOWN_MS + 1);
      expect((await custody.tick("BTC")).action).toBe("blocked");
      expect((await openAlerts(db)).map((x) => x.key)).toContain("custody_unresolved:BTC");
      const open = await db.query<{ id: string }>("SELECT id::text AS id FROM custody_transfers WHERE txid IS NULL");
      await custody.resolve(open.rows[0]!.id, { txid: "e".repeat(64), networkFee: 2_000n });
      expect((await openAlerts(db)).map((x) => x.key)).not.toContain("custody_unresolved:BTC");
      await expect(custody.resolve(open.rows[0]!.id, "not_sent")).rejects.toThrow(/not awaiting/);
    });
  });
}

for (const backend of BACKENDS) {
  describe(`alert delivery on ${backend.name}`, () => {
    it("posts each open alert once, and retries after a webhook failure", async () => {
      const { deliverAlerts, raiseAlert, resolveAlert } = await import("../src/ops/alerts.js");
      const db = await backend.open();
      try {
        expect(await raiseAlert(db, { kind: "t", key: "k1", severity: "critical", message: "hot wallet empty" })).toBe(true);
        expect(await raiseAlert(db, { kind: "t", key: "k1", severity: "critical", message: "again" })).toBe(false); // deduped
        await raiseAlert(db, { kind: "t", key: "k2", severity: "info", message: "resolved before delivery" });
        await resolveAlert(db, "k2");
        const bodies: string[] = [];
        let fail = true;
        const hook = (async (_u: string | URL | Request, init?: RequestInit) => {
          if (fail) return new Response("", { status: 500 });
          bodies.push(String(init?.body));
          return new Response("ok");
        }) as typeof fetch;
        await expect(deliverAlerts(db, "https://hook", hook)).rejects.toThrow(/500/);
        fail = false;
        expect(await deliverAlerts(db, "https://hook", hook)).toBe(1);
        expect(await deliverAlerts(db, "https://hook", hook)).toBe(0);
        expect(JSON.parse(bodies[0]!).text).toBe("[CRITICAL] hot wallet empty (k1)");
      } finally {
        await db.close();
      }
    });
  });
}
