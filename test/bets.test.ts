import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BetError, BetService } from "../src/bets/service.js";
import { CrashEngine } from "../src/bets/crash.js";
import { MinesService } from "../src/bets/mines.js";
import type { Database } from "../src/db/index.js";
import { hashServerSeed } from "../src/fairness/index.js";
import { MoneyLedger, move } from "../src/money/ledger.js";
import { handleV1 } from "../src/server/v1.js";
import { verifyBet, type PublicBet } from "../src/verify/index.js";
import { BACKENDS } from "./helpers/db.js";
import { WithdrawalService } from "../src/wallet/withdrawals.js";

for (const backend of BACKENDS) {
  describe(`bets on ${backend.name}`, () => {
    let db: Database;
    let ledger: MoneyLedger;
    let bets: BetService;
    let n = 0;
    const pid = () => `bp_${backend.name}_${++n}`;
    const rid = () => `r${++n}`;
    const fund = (p: string, amount: bigint, currency: "BTC" | "LTC" | "XMR" = "BTC") =>
      ledger.postNow({ kind: "deposit", currency, idempotencyKey: `fund_${p}_${++n}`, legs: move({ system: "external" }, { player: p }, amount) });
    const dice = (p: string, amount = 1_000n, requestId = rid()) =>
      bets.place(p, { game: "dice", currency: "BTC", amount, params: { target: 5000, direction: "under" }, requestId });

    beforeAll(async () => {
      db = await backend.open();
      ledger = new MoneyLedger(db);
      bets = new BetService(db);
    });
    afterAll(async () => { await db.close(); });

    it("settles a bet on the ledger and advances the nonce by one per bet", async () => {
      const p = pid();
      await fund(p, 100_000n);
      const seed = await bets.activeSeed(p);
      expect(seed.nextNonce).toBe(0);
      const placed: PublicBet[] = [];
      for (let i = 0; i < 20; i++) placed.push(await dice(p));
      expect(placed.map((b) => b.nonce)).toEqual(Array.from({ length: 20 }, (_, i) => i));
      expect(placed.every((b) => b.serverSeedHash === seed.serverSeedHash && b.clientSeed === seed.clientSeed)).toBe(true);
      const net = placed.reduce((s, b) => s + BigInt(b.payout) - BigInt(b.amount), 0n);
      expect(await ledger.balance({ player: p }, "BTC")).toBe(100_000n + net);
      expect(placed.some((b) => b.payout !== "0") && placed.some((b) => b.payout === "0")).toBe(true);
      expect((await bets.activeSeed(p)).nextNonce).toBe(20);
      expect((await ledger.audit()).problems).toEqual([]);
    });

    it("never reveals the server seed while the pair is active, then every bet verifies after rotation", async () => {
      const p = pid();
      await fund(p, 50_000n);
      const placed = [await dice(p), await bets.place(p, { game: "limbo", currency: "BTC", amount: 1_000n, params: { target: 250 }, requestId: rid() })];
      for (const b of placed) {
        expect(b.serverSeed).toBeNull();
        expect(verifyBet(b).status).toBe("pending_reveal");
      }
      const rot = await bets.rotate(p, "my-own-seed");
      expect(hashServerSeed(rot.revealed.serverSeed)).toBe(placed[0]!.serverSeedHash);
      expect(rot.revealed.betsPlayed).toBe(2);
      expect(rot.next).toMatchObject({ clientSeed: "my-own-seed", nextNonce: 0 });
      expect(rot.next.serverSeedHash).not.toBe(rot.revealed.serverSeedHash);
      for (const b of placed) {
        const fresh = (await bets.get(b.id))!;
        expect(fresh.serverSeed).toBe(rot.revealed.serverSeed);
        const v = verifyBet(fresh);
        expect(v.status, JSON.stringify(v.checks)).toBe("verified");
      }
      const next = await dice(p);
      expect(next).toMatchObject({ nonce: 0, clientSeed: "my-own-seed", serverSeedHash: rot.next.serverSeedHash });
    });

    it("plays and verifies plinko, and applies max profit to its best slot", async () => {
      const p = pid();
      await fund(p, 10_000_000n);
      const b = await bets.place(p, { game: "plinko", currency: "BTC", amount: 1_000n, params: { rows: 16, risk: "high" }, requestId: rid() });
      expect((b.outcome.path as number[]).length).toBe(16);
      // 16-row high pays up to 410.32x: 10,000 sats could win ~4.1M, above the 2M cap.
      await expect(bets.place(p, { game: "plinko", currency: "BTC", amount: 10_000n, params: { rows: 16, risk: "high" }, requestId: rid() })).rejects.toMatchObject({ code: "limit" });
      await bets.rotate(p);
      expect(verifyBet((await bets.get(b.id))!).status).toBe("verified");
    });

    it("the verifier catches a tampered outcome, payout or seed", async () => {
      const p = pid();
      await fund(p, 10_000n);
      const b = await dice(p);
      await bets.rotate(p);
      const real = (await bets.get(b.id))!;
      const roll = real.outcome.roll as number;
      expect(verifyBet({ ...real, outcome: { ...real.outcome, roll: (roll + 1) % 10_000 } }).status).toBe("mismatch");
      expect(verifyBet({ ...real, payout: String(BigInt(real.payout) + 1n) }).status).toBe("mismatch");
      expect(verifyBet(real, "0".repeat(64)).status).toBe("mismatch");
    });

    it("is idempotent per requestId: a retried bet is not placed twice", async () => {
      const p = pid();
      await fund(p, 10_000n);
      const id = rid();
      const a = await dice(p, 1_000n, id);
      const b = await dice(p, 1_000n, id);
      expect(b).toEqual(a);
      expect((await bets.history(p))).toHaveLength(1);
      expect((await bets.activeSeed(p)).nextNonce).toBe(1);
    });

    it("refuses a bet the player can't cover and does not consume the nonce", async () => {
      const p = pid();
      await fund(p, 500n);
      await expect(dice(p, 501n)).rejects.toMatchObject({ code: "insufficient_funds" });
      expect((await bets.activeSeed(p)).nextNonce).toBe(0);
      expect(await ledger.balance({ player: p }, "BTC")).toBe(500n);
      expect(await bets.history(p)).toEqual([]);
    });

    it("enforces minimum stake and maximum profit", async () => {
      const p = pid();
      await fund(p, 10_000_000n);
      await expect(dice(p, 99n)).rejects.toMatchObject({ code: "limit" });
      // 1,000,000x limbo on 100 sats could win ~1 BTC, far above the 0.02 BTC cap.
      await expect(bets.place(p, { game: "limbo", currency: "BTC", amount: 100n, params: { target: 100_000_000 }, requestId: rid() })).rejects.toMatchObject({ code: "limit" });
      // 2x on 2M sats wins exactly the cap: allowed.
      await expect(bets.place(p, { game: "limbo", currency: "BTC", amount: 2_000_000n, params: { target: 200 }, requestId: rid() })).resolves.toBeTruthy();
    });

    it("rejects bad input before touching the database", async () => {
      const p = pid();
      const bad: Parameters<BetService["place"]>[1][] = [
        { game: "roulette", currency: "BTC", amount: 1_000n, params: {}, requestId: rid() },
        { game: "dice", currency: "DOGE", amount: 1_000n, params: { target: 5000, direction: "under" }, requestId: rid() },
        { game: "dice", currency: "BTC", amount: 0n, params: { target: 5000, direction: "under" }, requestId: rid() },
        { game: "dice", currency: "BTC", amount: 1_000n, params: { target: 9900, direction: "under" }, requestId: rid() },
        { game: "dice", currency: "BTC", amount: 1_000n, params: { target: 5000, direction: "under" }, requestId: "has space" },
      ];
      for (const b of bad) await expect(bets.place(p, b)).rejects.toBeInstanceOf(BetError);
      await expect(bets.rotate(p, "bad:seed")).rejects.toBeInstanceOf(BetError);
    });

    it("seed pairs and bets are tamper-resistant in the database", async () => {
      const p = pid();
      await fund(p, 10_000n);
      const b = await dice(p);
      await expect(db.query("UPDATE bets SET payout = 999 WHERE id = $1", [b.id])).rejects.toThrow(/append-only/);
      await expect(db.query("UPDATE seed_pairs SET server_seed = $2 WHERE player_ref = $1", [p, "0".repeat(64)])).rejects.toThrow(/immutable/);
      await expect(db.query("UPDATE seed_pairs SET next_nonce = 0 WHERE player_ref = $1", [p])).rejects.toThrow(/backwards/);
      await expect(db.query("DELETE FROM seed_pairs WHERE player_ref = $1", [p])).rejects.toThrow(/cannot be deleted/);
    });

    it("serves the v1 API: public bet lookup, auth for everything else", async () => {
      const p = pid();
      await fund(p, 20_000n);
      const server: Server = createServer(async (req, res) => {
        const path = new URL(req.url ?? "/", "http://x").pathname;
        const send = (r: typeof res, status: number, body: unknown) => { r.writeHead(status, { "content-type": "application/json" }); r.end(JSON.stringify(body)); };
        const readJson = async (r: typeof req) => { let s = ""; for await (const c of r) s += c; return s ? JSON.parse(s) : {}; };
        try {
          const handled = await handleV1({ bets, ledger, crash: new CrashEngine(db), mines: new MinesService(db, bets), withdrawals: new WithdrawalService(db, { network: "testnet", rails: {}, kycTier: async () => 1 }), authenticate: async (r) => { const who = r.headers["x-player"]; if (typeof who !== "string") throw new Error("auth"); return who; } }, req, res, path, send, readJson);
          if (!handled) send(res, 404, {});
        } catch { send(res, 401, { error: "auth" }); }
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const call = (path: string, body?: unknown, player: string | null = p) =>
        fetch(base + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", ...(player ? { "x-player": player } : {}) }, body: body ? JSON.stringify(body) : null });
      try {
        expect((await call("/api/v1/balances", undefined, null)).status).toBe(401);
        expect(await (await call("/api/v1/balances")).json()).toEqual({ BTC: "20000", LTC: "0", XMR: "0" });
        const placed = await (await call("/api/v1/bets", { game: "dice", currency: "BTC", amount: "1000", params: { target: 5000, direction: "under" }, requestId: "web-1" })).json() as { bet: PublicBet; balance: string };
        expect(BigInt(placed.balance)).toBe(20_000n - 1_000n + BigInt(placed.bet.payout));
        expect((await call("/api/v1/bets", { game: "dice", currency: "BTC", amount: 1000, params: {}, requestId: "x" })).status).toBe(400);
        expect((await call("/api/v1/bets", { game: "dice", currency: "BTC", amount: "1500000", params: { target: 5000, direction: "under" }, requestId: "big" })).status).toBe(402);
        const pub = await call(`/api/v1/bets/${placed.bet.id}`, undefined, null);
        expect(pub.status).toBe(200);
        expect(((await pub.json()) as PublicBet).serverSeed).toBeNull();
        expect((await call("/api/v1/bets/0123456789abcdef0123", undefined, null)).status).toBe(404);
        const rot = await (await call("/api/v1/fairness/rotate", { clientSeed: "abc" })).json() as { revealed: { serverSeed: string } };
        const after = await (await call(`/api/v1/bets/${placed.bet.id}`, undefined, null)).json() as PublicBet;
        expect(after.serverSeed).toBe(rot.revealed.serverSeed);
        expect(verifyBet(after).status).toBe("verified");
        expect((await (await call("/api/v1/bets")).json() as PublicBet[]).map((b) => b.id)).toEqual([placed.bet.id]);
        // Withdrawals: routes exist, rails not configured here → 503; bad input → 400; list is the player's own.
        expect((await call("/api/v1/withdrawals", { currency: "BTC", rail: "onchain", destination: "tb1q", amount: "60000", requestId: "w1" })).status).toBe(503);
        expect((await call("/api/v1/withdrawals", { currency: "BTC", rail: "onchain", destination: "tb1q", amount: 60000, requestId: "w1" })).status).toBe(400);
        expect((await call("/api/v1/withdrawals/quote?currency=LTC")).status).toBe(503);
        expect(await (await call("/api/v1/withdrawals")).json()).toEqual([]);
        expect((await call("/api/v1/withdrawals/0123456789abcdef0123/cancel", {})).status).toBe(404);
      } finally {
        server.close();
      }
    });

    it.runIf(backend.name === "postgres")("parallel bets from one player get distinct consecutive nonces", async () => {
      const p = pid();
      await fund(p, 1_000_000n);
      const placed = await Promise.all(Array.from({ length: 25 }, () => dice(p)));
      expect(placed.map((b) => b.nonce).sort((a, b) => a - b)).toEqual(Array.from({ length: 25 }, (_, i) => i));
      expect((await ledger.audit()).problems).toEqual([]);
    });
  });
}
