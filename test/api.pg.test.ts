import pg from "pg";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { AccountService, DAILY_TOP_UP, STARTING_BALANCE } from "../src/accounts/service.js";
import { PgAccountStore } from "../src/accounts/pgStore.js";
import { PgLedgerPort } from "../src/ledger/port.js";
import { ChipLedger } from "../src/ledger/index.js";
import { createApp } from "../src/server/http.js";
import { PlayService } from "../src/server/play.js";
import { settleDice } from "../src/games/dice.js";
import { msToReach, settleCrash } from "../src/games/crash.js";
import { CryptoRandom } from "../src/rng/index.js";
import { arcadeInfo } from "../src/games/arcade/index.js";

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

d("HTTP API against the real engine", () => {
  let pool: pg.Pool, server: Server, base: string;
  let clock = 1_000_000;
  const crashPoints: number[] = [];

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url! });
    await pool.query("DROP TABLE IF EXISTS game_rounds, play_intervals, password_reset_tokens, sessions, accounts, ledger_entries, ledger_transactions, ledger_balances, ledger_accounts CASCADE");
    for (const f of ["001_ledger.sql", "002_accounts.sql", "003_rounds.sql", "009_arcade_game.sql"]) await pool.query(readFileSync(new URL(`../db/migrations/${f}`, import.meta.url), "utf8"));
    const accounts = new AccountService(new PgAccountStore(pool), new PgLedgerPort(pool), { sendPasswordReset: async () => {} });
    server = createApp({ pool, accounts, play: new PlayService(pool, new CryptoRandom(), () => clock) });
    await new Promise<void>((r) => server.listen(0, r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { server.close(); await pool.end(); });

  let cookie = "";
  async function api(path: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
    const res = await fetch(base + path, { method, headers: { "content-type": "application/json", cookie }, body: body === undefined ? null : JSON.stringify(body) });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0]!;
    return { status: res.status, json: (await res.json().catch(() => null)) as any };
  }

  it("rejects anonymous play and under-18 sign-up", async () => {
    cookie = "";
    expect((await api("/api/dice/roll", { stake: 10, target: 5000, direction: "under" })).status).toBe(401);
    const kid = await api("/api/signup", { email: "kid@example.com", password: "correct horse battery", displayName: "Kid", dateOfBirth: "2015-01-01" });
    expect(kid.status).toBe(403);
    expect(kid.json.error).toBe("underage");
  });

  it("signs up with the starting balance and a session cookie", async () => {
    const r = await api("/api/signup", { email: "j@example.com", password: "correct horse battery", displayName: "Jay", dateOfBirth: "1990-01-01" });
    expect(r.status).toBe(201);
    expect(r.json.balance).toBe(STARTING_BALANCE);
    expect(cookie).toMatch(/^fd_session=/);
  });

  it("dice: payout and balance match the engine exactly, for many bets", async () => {
    let balance = (await api("/api/me")).json.balance;
    for (let i = 0; i < 40; i++) {
      const bet = { stake: 7 + i, target: 1000 + i * 200, direction: i % 2 ? "over" : "under" } as const;
      const r = await api("/api/dice/roll", bet);
      expect(r.status).toBe(200);
      const expected = settleDice(bet, r.json.roll);
      expect(r.json.payout).toBe(expected.payout);
      expect(r.json.win).toBe(expected.win);
      balance = balance - bet.stake + expected.payout;
      expect(r.json.balance).toBe(balance);
    }
  });

  it("arcade: lists 50 games, and every mechanic settles on the ledger exactly as the multiplier says", async () => {
    const games = (await api("/api/arcade/games")).json as ReturnType<typeof arcadeInfo>;
    expect(games).toHaveLength(50);
    let balance = (await api("/api/me")).json.balance;
    for (const mechanic of ["wheel", "reels", "tiles", "orbit"] as const) {
      const g = games.find((x) => x.mechanic === mechanic)!;
      const params = mechanic === "tiles" ? { pick: 0 } : mechanic === "orbit" ? { targetBps: 20_000 } : {};
      for (let i = 0; i < 5; i++) {
        const r = await api("/api/arcade/play", { game: g.id, stake: 10 + i, params });
        expect(r.status, JSON.stringify(r.json)).toBe(200);
        expect(r.json.payout).toBe(Math.floor(((10 + i) * r.json.multiplierBps) / 10_000));
        balance = balance - (10 + i) + r.json.payout;
        expect(r.json.balance).toBe(balance);
      }
    }
    expect((await api("/api/me")).json.balance).toBe(balance);
  });

  it("arcade: refuses unknown games, bad params and over-balance stakes without moving chips", async () => {
    const before = (await api("/api/me")).json.balance;
    expect((await api("/api/arcade/play", { game: "nope", stake: 10 })).status).toBe(400);
    expect((await api("/api/arcade/play", { game: "gem-rush", stake: 10, params: { pick: 99 } })).status).toBe(400);
    expect((await api("/api/arcade/play", { game: "prism-spin", stake: 1.5 })).status).toBe(400);
    expect((await api("/api/arcade/play", { game: "prism-spin", stake: 10_000_000 })).json.error).toBe("insufficient_chips");
    expect((await api("/api/me")).json.balance).toBe(before);
  });

  it("dice: refuses bets over the balance and invalid targets", async () => {
    expect((await api("/api/dice/roll", { stake: 10_000_000, target: 5000, direction: "under" })).json.error).toBe("insufficient_chips");
    expect((await api("/api/dice/roll", { stake: 10, target: 50, direction: "under" })).status).toBe(400);
    expect((await api("/api/dice/roll", { stake: 1.5, target: 5000, direction: "under" })).status).toBe(400);
  });

  it("crash: cash-out pays stake x the displayed multiplier at the server clock; the crash point stays secret while live", async () => {
    const before = (await api("/api/me")).json.balance;
    const start = await api("/api/crash/start", { stake: 100 });
    expect(start.json.status).toBe("live");
    expect(start.json.crashPoint).toBeNull();
    expect(JSON.stringify(start.json)).not.toContain("secret");
    expect((await api("/api/crash/start", { stake: 100 })).json.error).toBe("round_in_progress");
    clock += 1; // one ms later: multiplier is still 1.00x, below the minimum cash-out
    const state = await api("/api/crash/state");
    expect(state.json.status === "live" || state.json.status === "crashed").toBe(true);
    if (state.json.status === "live") {
      clock += msToReach(150); // 1.50x at the server clock
      const out = await api("/api/crash/cashout", {}, "POST");
      expect(out.status).toBe(200);
      if (out.json.status === "cashed_out") {
        const expected = settleCrash({ stake: 100, cashoutAt: out.json.cashedOutAt }, out.json.crashPoint);
        expect(out.json.cashedOutAt).toBeGreaterThanOrEqual(150);
        expect(out.json.payout).toBe(expected.payout);
        expect(out.json.balance).toBe(before - 100 + expected.payout);
      } else {
        expect(out.json.status).toBe("crashed");
        expect(out.json.crashPoint).toBeLessThan(150 + 2);
        expect(out.json.balance).toBe(before - 100);
      }
    }
  });

  it("crash: cashing out before 1.01x is refused and the round keeps running", async () => {
    const s = await api("/api/crash/start", { stake: 10 });
    expect(s.status).toBe(200);
    const early = await api("/api/crash/cashout", {}, "POST");
    expect(early.status).toBe(400);
    const st = await api("/api/crash/state");
    expect(st.json.status).toBe("live");
    clock += 24 * 3600_000; // let it crash so the next tests start clean
    expect((await api("/api/crash/state")).json.status).toBe("crashed");
  });

  it("crash: a round left running past its crash point settles as a loss", async () => {
    for (let i = 0; i < 30; i++) {
      const s = await api("/api/crash/start", { stake: 10 });
      if (s.status !== 200) break;
      clock += 10 * 60_000; // far past any crash point under 1000x... settle lazily
      const st = await api("/api/crash/state");
      if (st.json.status === "live") { await api("/api/crash/cashout", {}, "POST"); continue; }
      expect(st.json.status).toBe("crashed");
      expect(st.json.payout).toBe(0);
      expect(st.json.crashPoint).toBeGreaterThanOrEqual(100);
      return;
    }
  });

  it("blackjack: balance change equals settled payouts minus stakes, and the hole card stays hidden", async () => {
    let settledRounds = 0;
    for (let i = 0; i < 30; i++) {
      const before = (await api("/api/me")).json.balance;
      let v = (await api("/api/blackjack/deal", { stake: 20 })).json;
      if (v.phase === "player") {
        expect(v.dealer.cards).toHaveLength(1);
        expect(v.dealer.hiddenCards).toBe(1);
        expect(JSON.stringify(v)).not.toContain("shoe");
        const resumed = (await api("/api/blackjack/state")).json;
        expect(resumed.dealer.cards).toHaveLength(1);
        { const dup = await api("/api/blackjack/deal", { stake: 20 }); expect(dup.json, JSON.stringify(dup)).toMatchObject({ error: "round_in_progress" }); }
        while (v.phase === "player") {
          const action = v.legalActions.includes("double") && i % 3 === 0 ? "double" : v.legalActions.includes("split") && i % 4 === 0 ? "split" : (v.hands[v.active].total < 17 ? "hit" : "stand");
          v = (await api("/api/blackjack/action", { action })).json;
        }
      }
      expect(v.phase).toBe("settled");
      const staked = v.hands.reduce((s: number, h: any) => s + h.stake, 0);
      const paid = v.hands.reduce((s: number, h: any) => s + h.payout, 0);
      expect(v.balance).toBe(before - staked + paid);
      for (const h of v.hands) {
        const expectedPayout = ({ blackjack: Math.floor(h.stake * 2.5), win: h.stake * 2, push: h.stake, lose: 0, bust: 0 } as any)[h.outcome];
        expect(h.payout).toBe(expectedPayout);
      }
      settledRounds++;
    }
    expect(settledRounds).toBe(30);
  });

  it("daily top-up works once, and the ledger audits clean after all of this play", async () => {
    const before = (await api("/api/me")).json.balance;
    const t = await api("/api/topup", {});
    expect(t.status).toBe(200);
    expect(t.json.balance).toBe(before + DAILY_TOP_UP);
    expect((await api("/api/topup", {})).status).toBe(409);
    expect(await new ChipLedger(pool).audit()).toEqual([]);
  });

  it("export returns data without secrets; delete needs the password and removes the account", async () => {
    const exp = await api("/api/account/export");
    expect(exp.status).toBe(200);
    expect(exp.json.profile.email).toBe("j@example.com");
    expect(JSON.stringify(exp.json)).not.toContain("scrypt$");
    expect((await api("/api/account/delete", { password: "nope" })).status).toBe(401);
    expect((await api("/api/account/delete", { password: "correct horse battery" })).status).toBe(200);
    expect((await api("/api/me")).status).toBe(401);
  });
});
