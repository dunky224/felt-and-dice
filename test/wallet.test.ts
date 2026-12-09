import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/index.js";
import { MoneyLedger, houseShardFor, move } from "../src/money/ledger.js";
import { AddressBook } from "../src/wallet/addresses.js";
import { DepositMismatchError, DepositProcessor, type DepositObservation } from "../src/wallet/deposits.js";
import { EsploraClient, EsploraDepositSource } from "../src/wallet/esplora.js";
import { deriveReceiveAddress, isSegwitAddress, parseExtendedPublicKey } from "../src/wallet/hd.js";
import { LightningDeposits, LndRestClient } from "../src/wallet/lightning.js";
import { MoneroDepositSource, MoneroWalletRpc, digestAuthorization, parseDigestChallenge } from "../src/wallet/monero.js";
import { btcWithdrawalRail, requiredConfirmations } from "../src/wallet/policy.js";
import { dollarsToCents, usdCentsFor } from "../src/wallet/prices.js";
import { DepositWatcher } from "../src/wallet/watcher.js";
import { BACKENDS } from "./helpers/db.js";

// BIP84 reference vector (mnemonic "abandon ×11 about"), account 0. Public test data, never funded on mainnet.
const BIP84_ZPUB = "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const BIP84_ZPRV = "zprvAdG4iTXWBoARxkkzNpNh8r6Qag3irQB8PzEMkAFeTRXxHpbF9z4QgEvBRmfvqWvGp42t42nvgGpNgYSJA9iefm1yYNZKEm7z6qUWCroSQnE";
const h = (n: number) => n.toString(16).padStart(64, "0");

describe("HD derivation", () => {
  it("matches the BIP84 reference vectors", () => {
    const key = parseExtendedPublicKey(BIP84_ZPUB, "mainnet");
    expect(deriveReceiveAddress(key, 0, "BTC", "mainnet")).toBe("bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu");
    expect(deriveReceiveAddress(key, 1, "BTC", "mainnet")).toBe("bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g");
  });

  it("derives Litecoin addresses from the same key with the ltc prefix and same program", () => {
    const key = parseExtendedPublicKey(BIP84_ZPUB, "mainnet");
    const ltc = deriveReceiveAddress(key, 0, "LTC", "mainnet");
    expect(ltc.startsWith("ltc1q")).toBe(true);
    expect(isSegwitAddress(ltc, "LTC", "mainnet")).toBe(true);
    expect(isSegwitAddress(ltc, "BTC", "mainnet")).toBe(false);
  });

  it("refuses private keys, wrong networks and garbage", () => {
    expect(() => parseExtendedPublicKey(BIP84_ZPRV, "mainnet")).toThrow(/PRIVATE/);
    expect(() => parseExtendedPublicKey(BIP84_ZPUB, "testnet")).toThrow(/network/);
    expect(() => parseExtendedPublicKey("zpub-not-a-key", "mainnet")).toThrow();
    const key = parseExtendedPublicKey(BIP84_ZPUB, "mainnet");
    expect(() => deriveReceiveAddress(key, -1, "BTC", "mainnet")).toThrow();
    expect(() => deriveReceiveAddress(key, 2 ** 31, "BTC", "mainnet")).toThrow();
  });
});

describe("rail policy", () => {
  it("applies the confirmation tiers at their boundaries", () => {
    expect(requiredConfirmations("BTC", "lightning", 500n)).toBe(0);
    expect(requiredConfirmations("BTC", "onchain", 999_999n)).toBe(1);
    expect(requiredConfirmations("BTC", "onchain", 1_000_000n)).toBe(2);
    expect(requiredConfirmations("BTC", "onchain", 10_000_000n)).toBe(2);
    expect(requiredConfirmations("BTC", "onchain", 10_000_001n)).toBe(3);
    expect(requiredConfirmations("LTC", "onchain", 49_999_999n)).toBe(1);
    expect(requiredConfirmations("LTC", "onchain", 50_000_000n)).toBe(3);
    expect(requiredConfirmations("XMR", "xmr", 499_999_999_999n)).toBe(1);
    expect(requiredConfirmations("XMR", "xmr", 500_000_000_000n)).toBe(3);
    expect(requiredConfirmations("XMR", "xmr", 5_000_000_000_000n)).toBe(3);
    expect(requiredConfirmations("XMR", "xmr", 5_000_000_000_001n)).toBe(10);
    expect(() => requiredConfirmations("LTC", "lightning", 1n)).toThrow();
    expect(() => requiredConfirmations("BTC", "onchain", 0n)).toThrow();
  });

  it("forces BTC withdrawals above 1M sats on-chain", () => {
    expect(btcWithdrawalRail(1_000_000n)).toBe("lightning");
    expect(btcWithdrawalRail(1_000_001n)).toBe("onchain");
  });

  it("converts prices to integer cents and rounds deposit values up", () => {
    expect(dollarsToCents(97123.456)).toBe(9_712_346n);
    expect(dollarsToCents(0.1 + 0.2)).toBe(30n);
    expect(() => dollarsToCents(-1)).toThrow();
    expect(usdCentsFor(1n, "BTC", 10_000_000n)).toBe(1n);
    expect(usdCentsFor(100_000_000n, "BTC", 10_000_000n)).toBe(10_000_000n);
  });
});

describe("monero digest auth", () => {
  it("produces the RFC 2617 reference response", () => {
    const challenge = parseDigestChallenge('Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"');
    const header = digestAuthorization(challenge, "Mufasa", "Circle Of Life", "GET", "/dir/index.html", "0a4f113b");
    expect(header).toContain('response="6629fae49393a05397450978507c4ef1"');
  });
});

for (const backend of BACKENDS) {
  describe(`deposits on ${backend.name}`, () => {
    let db: Database;
    let ledger: MoneyLedger;
    let processor: DepositProcessor;
    let n = 0;
    const pid = () => `dp_${backend.name}_${++n}`;
    const obs = (o: Partial<DepositObservation> & Pick<DepositObservation, "playerRef">): DepositObservation => ({
      currency: "LTC", rail: "onchain", txid: h(++n), vout: 0, amount: 10_000_000n, confirmations: 0, inChain: true, ...o,
    });

    beforeAll(async () => {
      db = await backend.open();
      ledger = new MoneyLedger(db);
      processor = new DepositProcessor(db);
    });
    afterAll(async () => {
      await db.close();
    });

    it("waits for confirmations, credits exactly once, and survives replays", async () => {
      const p = pid();
      const o = obs({ playerRef: p, amount: 60_000_000n }); // 0.6 LTC: needs 3
      expect(await processor.process(o)).toBe("seen");
      expect(await processor.process({ ...o, confirmations: 2 })).toBe("confirming");
      expect(await ledger.balance({ player: p }, "LTC")).toBe(0n);
      expect(await processor.process({ ...o, confirmations: 3 })).toBe("credited");
      for (let i = 0; i < 5; i++) expect(await processor.process({ ...o, confirmations: 4 + i })).toBe("already_credited");
      expect(await ledger.balance({ player: p }, "LTC")).toBe(60_000_000n);
      const rows = await db.query("SELECT 1 FROM money_transactions WHERE idempotency_key = $1", [`deposit:LTC:${o.txid}:0`]);
      expect(rows.rows).toHaveLength(1);
    });

    it("credits two outputs of one transaction separately (unique on txid + vout)", async () => {
      const p = pid();
      const txid = h(++n);
      await processor.process(obs({ playerRef: p, txid, vout: 0, amount: 1_000n, confirmations: 1 }));
      await processor.process(obs({ playerRef: p, txid, vout: 3, amount: 2_000n, confirmations: 1 }));
      await processor.process(obs({ playerRef: p, txid, vout: 3, amount: 2_000n, confirmations: 2 }));
      expect(await ledger.balance({ player: p }, "LTC")).toBe(3_000n);
    });

    it("refuses an observation that contradicts the stored deposit", async () => {
      const p = pid();
      const o = obs({ playerRef: p, confirmations: 1 });
      await processor.process(o);
      await expect(processor.process({ ...o, amount: o.amount + 1n })).rejects.toBeInstanceOf(DepositMismatchError);
      await expect(processor.process({ ...o, playerRef: pid() })).rejects.toBeInstanceOf(DepositMismatchError);
      expect(await ledger.balance({ player: p }, "LTC")).toBe(o.amount);
    });

    it("credits Lightning instantly", async () => {
      const p = pid();
      expect(await processor.process(obs({ playerRef: p, currency: "BTC", rail: "lightning", amount: 25_000n }))).toBe("credited");
      expect(await ledger.balance({ player: p }, "BTC")).toBe(25_000n);
    });

    it("ignores a vanished transaction it never saw, and resets an unconfirmed one", async () => {
      const p = pid();
      expect(await processor.process(obs({ playerRef: p, inChain: false }))).toBe("ignored");
      const o = obs({ playerRef: p, amount: 60_000_000n, confirmations: 1 });
      await processor.process(o);
      expect(await processor.process({ ...o, inChain: false })).toBe("seen");
      expect(await ledger.balance({ player: p }, "LTC")).toBe(0n);
    });

    it("reverses a reorged deposit, recovers what it can, books the shortfall to the house and holds the account", async () => {
      const p = pid();
      const o = obs({ playerRef: p, amount: 10_000n, confirmations: 1 });
      await processor.process(o);
      // Player loses 7,000 of it before the reorg.
      await ledger.postNow({ kind: "bet", currency: "LTC", idempotencyKey: `bet_${p}`, legs: move({ player: p }, { system: "house", shard: houseShardFor(p) }, 7_000n) });
      const houseBefore = await ledger.balance({ system: "house", shard: houseShardFor(p) }, "LTC");
      expect(await processor.process({ ...o, inChain: false })).toBe("reversed");
      expect(await processor.process({ ...o, inChain: false })).toBe("already_reversed");
      expect(await processor.process({ ...o, confirmations: 9 })).toBe("already_reversed");
      expect(await ledger.balance({ player: p }, "LTC")).toBe(0n);
      expect(await ledger.balance({ system: "house", shard: houseShardFor(p) }, "LTC")).toBe(houseBefore - 7_000n);
      const holds = await db.query<{ reason: string }>("SELECT reason FROM account_holds WHERE player_ref = $1 AND cleared_at IS NULL", [p]);
      expect(holds.rows.map((r) => r.reason)).toEqual(["deposit_reversed"]);
      expect((await ledger.audit()).problems).toEqual([]);
    });

    it("holds instead of crediting when the source flags the deposit", async () => {
      const p = pid();
      const o = obs({ playerRef: p, currency: "XMR", rail: "xmr", amount: 1_000_000n, confirmations: 5, holdReason: "unlock_time 999999" });
      expect(await processor.process(o)).toBe("held");
      expect(await processor.process(o)).toBe("held");
      expect(await ledger.balance({ player: p }, "XMR")).toBe(0n);
      const holds = await db.query("SELECT 1 FROM account_holds WHERE player_ref = $1", [p]);
      expect(holds.rows).toHaveLength(1);
    });

    it("snapshots a USD value at credit time and keeps it when the price moves", async () => {
      const p = pid();
      await db.query("INSERT INTO price_samples (currency, usd_cents_per_major) VALUES ('BTC', 10000000)");
      const o = obs({ playerRef: p, currency: "BTC", rail: "lightning", amount: 50_000n });
      await processor.process(o);
      await db.query("INSERT INTO price_samples (currency, usd_cents_per_major) VALUES ('BTC', 90000000)");
      const row = await db.query<{ c: string; b: string }>("SELECT usd_cents::text AS c, usd_basis AS b FROM deposits WHERE txid = $1", [o.txid]);
      expect(row.rows[0]).toEqual({ c: "5000", b: "live" });
    });

    it("issues fresh BTC/LTC addresses only after the current one is used, and one XMR subaddress per player", async () => {
      let sub = 0;
      const book = new AddressBook(db, {
        network: "mainnet",
        accounts: { BTC: parseExtendedPublicKey(BIP84_ZPUB, "mainnet"), LTC: parseExtendedPublicKey(BIP84_ZPUB, "mainnet") },
        monero: { createSubaddress: async () => ({ address: `8xmrsub${++sub}`, index: sub }) },
      });
      const p = pid();
      const a1 = await book.depositAddress(p, "BTC");
      expect(await book.depositAddress(p, "BTC")).toBe(a1);
      await processor.process(obs({ playerRef: p, currency: "BTC", address: a1, amount: 5_000n }));
      const a2 = await book.depositAddress(p, "BTC");
      expect(a2).not.toBe(a1);
      expect(isSegwitAddress(a2, "BTC", "mainnet")).toBe(true);
      const other = await book.depositAddress(pid(), "BTC");
      expect(new Set([a1, a2, other]).size).toBe(3);
      const x1 = await book.depositAddress(p, "XMR");
      expect(await book.depositAddress(p, "XMR")).toBe(x1);
      expect(await book.playerForXmrIndex(1)).toEqual({ playerRef: p, address: x1 });
      expect((await book.watchList("BTC")).map((w) => w.address)).toEqual(expect.arrayContaining([a1, a2, other]));
    });

    it("runs the Esplora source end to end through the watcher, including a reorg", async () => {
      const db = await backend.open();
      const ledger = new MoneyLedger(db);
      const processor = new DepositProcessor(db);
      const p = pid();
      const address = "ltc1qexampleaddress";
      const txid = h(++n);
      let tip = 100;
      let listed = true;
      const fake: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith("/blocks/tip/height")) return new Response(String(tip));
        if (url.includes(`/address/${address}/txs`)) {
          return Response.json(listed ? [{ txid, status: { confirmed: true, block_height: 100 }, vout: [{ scriptpubkey_address: "ltc1qsomeoneelse", value: 5 }, { scriptpubkey_address: address, value: 20_000_000 }] }] : []);
        }
        if (url.includes(`/tx/${txid}/status`)) return new Response("not found", { status: 404 });
        return new Response("unexpected", { status: 500 });
      };
      const source = new EsploraDepositSource("LTC", new EsploraClient("https://esplora.test/api", fake), db, async () => [{ address, playerRef: p, currency: "LTC", index: 0 }]);
      const logs: string[] = [];
      const watcher = new DepositWatcher(processor, [{ name: "ltc", scan: () => source.scan() }], (e) => logs.push(e));
      expect((await watcher.tick()).outcomes).toEqual({ credited: 1 });
      tip = 101;
      expect((await watcher.tick()).outcomes).toEqual({ already_credited: 1 });
      expect(await ledger.balance({ player: p }, "LTC")).toBe(20_000_000n);
      listed = false;
      expect((await watcher.tick()).outcomes).toEqual({ reversed: 1 });
      expect(await ledger.balance({ player: p }, "LTC")).toBe(0n);
      expect(logs).toEqual(["deposit_credited", "deposit_reversed"]);
      expect((await ledger.audit()).problems).toEqual([]);
      await db.close();
    });

    it("keeps going when one source fails", async () => {
      const p = pid();
      const good = obs({ playerRef: p, currency: "BTC", rail: "lightning", amount: 1_234n });
      const watcher = new DepositWatcher(processor, [
        { name: "broken", scan: async () => { throw new Error("node down"); } },
        { name: "ok", scan: async () => [good] },
      ], () => undefined);
      const report = await watcher.tick();
      expect(report.errors).toEqual([{ source: "broken", error: "Error: node down" }]);
      expect(report.outcomes).toEqual({ credited: 1 });
    });

    it("creates Lightning invoices with the cap, and credits a settled one once", async () => {
      const p = pid();
      const hashHex = h(++n);
      let state = "OPEN";
      const calls: string[] = [];
      const fake: typeof fetch = async (input, init) => {
        const url = String(input);
        calls.push(`${init?.method ?? "GET"} ${url.replace(/^https:\/\/lnd\.test/, "")}`);
        expect((init?.headers as Record<string, string>)["Grpc-Metadata-macaroon"]).toBe("0201abcd");
        if (url.endsWith("/v1/invoices")) return Response.json({ r_hash: Buffer.from(hashHex, "hex").toString("base64"), payment_request: "lnbc1..." });
        if (url.includes("/v2/invoices/lookup")) return Response.json({ state, amt_paid_sat: state === "SETTLED" ? "40000" : "0" });
        return new Response("", { status: 500 });
      };
      const ln = new LightningDeposits(db, new LndRestClient("https://lnd.test", "0201abcd", fake));
      await expect(ln.createInvoice(p, 1_000_001n)).rejects.toThrow(/on-chain/);
      const inv = await ln.createInvoice(p, 40_000n);
      expect(inv.paymentHash).toBe(hashHex);
      expect(calls.at(-1)).toBe("POST /v1/invoices");
      const watcher = new DepositWatcher(processor, [{ name: "ln", scan: () => ln.scan(), onCredited: (o) => ln.markSettled(o.txid) }], () => undefined);
      expect((await watcher.tick()).outcomes).toEqual({});
      state = "SETTLED";
      expect((await watcher.tick()).outcomes).toEqual({ credited: 1 });
      expect((await watcher.tick()).outcomes).toEqual({});
      expect(await ledger.balance({ player: p }, "BTC")).toBe(40_000n);
      expect(calls.filter((c) => c.includes("lookup")).every((c) => c.includes(`payment_hash=${Buffer.from(hashHex, "hex").toString("base64url")}`))).toBe(true);
    });

    it("reads XMR transfers per subaddress and holds locked outputs", async () => {
      const db = await backend.open();
      const ledger = new MoneyLedger(db);
      const processor = new DepositProcessor(db);
      const p = pid();
      const q = pid();
      const t1 = h(++n);
      const t2 = h(++n);
      const fake: typeof fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { method: string };
        if (body.method === "get_height") return Response.json({ result: { height: 3_000_000 } });
        if (body.method === "get_transfers") {
          return Response.json({ result: {
            in: [
              { txid: t1, amount: 400_000_000_000, confirmations: 1, subaddr_index: { major: 0, minor: 11 }, address: "8a" },
              { txid: t2, amount: 1_000_000, confirmations: 20, subaddr_index: { major: 0, minor: 12 }, address: "8b", unlock_time: 3_100_000 },
              { txid: h(999), amount: 5, confirmations: 20, subaddr_index: { major: 1, minor: 0 }, address: "8c" },
            ],
          } });
        }
        return Response.json({ error: { message: "unexpected" } });
      };
      const owners: Record<number, { playerRef: string; address: string }> = { 11: { playerRef: p, address: "8a" }, 12: { playerRef: q, address: "8b" } };
      const source = new MoneroDepositSource(db, new MoneroWalletRpc("http://xmr.test", undefined, fake), async (i) => owners[i] ?? null);
      const watcher = new DepositWatcher(processor, [{ name: "xmr", scan: () => source.scan() }], () => undefined);
      expect((await watcher.tick()).outcomes).toEqual({ credited: 1, held: 1 });
      expect(await ledger.balance({ player: p }, "XMR")).toBe(400_000_000_000n);
      expect(await ledger.balance({ player: q }, "XMR")).toBe(0n);
      await db.close();
    });

    it("leaves the books balanced after everything above", async () => {
      expect((await ledger.audit()).problems).toEqual([]);
    });
  });
}

describe("source resilience", () => {
  it("one failing per-deposit recheck does not abort an Esplora scan", async () => {
    const db = await BACKENDS[0]!.open();
    const processor = new DepositProcessor(db);
    const stale = h(7001);
    await processor.process({ currency: "LTC", rail: "onchain", txid: stale, vout: 0, playerRef: "r1", address: "ltc1qold", amount: 5_000n, confirmations: 1, inChain: true });
    const fresh = h(7002);
    const fake: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/blocks/tip/height")) return new Response("50");
      if (url.includes("/address/ltc1qnew/txs")) return Response.json([{ txid: fresh, status: { confirmed: true, block_height: 50 }, vout: [{ scriptpubkey_address: "ltc1qnew", value: 9_000 }] }]);
      return new Response("boom", { status: 503 });
    };
    const source = new EsploraDepositSource("LTC", new EsploraClient("https://e.test", fake), db, async () => [{ address: "ltc1qnew", playerRef: "r2", currency: "LTC", index: 1 }]);
    const found = await source.scan();
    expect(found.map((o) => o.txid)).toEqual([fresh]);
    await db.close();
  });
});
