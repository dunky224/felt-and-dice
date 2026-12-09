import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ChipLedger, InsufficientChipsError, transfer, withTransaction } from "../src/ledger/index.js";
import { playCrashRound, playDiceRound } from "../src/rounds.js";
import { SeededRandom } from "../src/rng/index.js";

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

d("chip ledger (PostgreSQL)", () => {
  let pool: pg.Pool;
  let ledger: ChipLedger;
  const id = () => `p_${Math.random().toString(36).slice(2, 10)}`;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url! });
    await pool.query("DROP TABLE IF EXISTS ledger_entries, ledger_transactions, ledger_balances, ledger_accounts CASCADE");
    await pool.query(readFileSync(new URL("../db/migrations/001_ledger.sql", import.meta.url), "utf8"));
    ledger = new ChipLedger(pool);
  });
  afterAll(async () => { await pool.end(); });

  it("gives a starting balance exactly once, even if the request is retried", async () => {
    const p = id();
    expect((await ledger.openWallet(p, 1000)).created).toBe(true);
    expect((await ledger.openWallet(p, 1000)).created).toBe(false);
    expect(await ledger.balance(p)).toBe(1000);
  });

  it("allows one daily top-up per UTC day", async () => {
    const p = id(); await ledger.openWallet(p, 100);
    expect((await ledger.dailyTopUp(p, 50, "2026-12-09")).created).toBe(true);
    expect((await ledger.dailyTopUp(p, 50, "2026-12-09")).created).toBe(false);
    expect((await ledger.dailyTopUp(p, 50, "2026-12-10")).created).toBe(true);
    expect(await ledger.balance(p)).toBe(200);
  });

  it("refuses a stake larger than the balance and writes nothing", async () => {
    const p = id(); await ledger.openWallet(p, 100);
    await expect(withTransaction(pool, (c) => transfer(c, { kind: "stake", from: { player: p }, to: { system: "table" }, amount: 101, idempotencyKey: `s:${p}` }))).rejects.toBeInstanceOf(InsufficientChipsError);
    expect(await ledger.balance(p)).toBe(100);
    expect(await ledger.statement(p)).toHaveLength(1);
  });

  it("rejects fractional, zero and negative amounts", async () => {
    const p = id();
    for (const amount of [0, -5, 1.5, Number.NaN]) {
      await expect(ledger.openWallet(p, amount)).rejects.toThrow();
    }
  });

  it("cannot update or delete ledger entries", async () => {
    const p = id(); await ledger.openWallet(p, 10);
    await expect(pool.query("UPDATE ledger_entries SET amount = 999999 WHERE id = (SELECT max(id) FROM ledger_entries)")).rejects.toThrow(/append-only/);
    await expect(pool.query("DELETE FROM ledger_entries")).rejects.toThrow(/append-only/);
    await expect(pool.query("TRUNCATE ledger_entries")).rejects.toThrow(/append-only/);
    await expect(pool.query("UPDATE ledger_transactions SET kind = 'payout'")).rejects.toThrow(/append-only/);
  });

  it("has no transaction kind that could move chips out to money", async () => {
    await expect(pool.query("INSERT INTO ledger_transactions (kind, idempotency_key) VALUES ('cash_out', 'x1')")).rejects.toThrow();
    await expect(pool.query("INSERT INTO ledger_transactions (kind, idempotency_key) VALUES ('purchase', 'x2')")).rejects.toThrow();
  });

  it("does not lose chips under concurrent stakes", async () => {
    const p = id(); await ledger.openWallet(p, 100);
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) =>
      withTransaction(pool, (c) => transfer(c, { kind: "stake", from: { player: p }, to: { system: "table" }, amount: 10, idempotencyKey: `conc:${p}:${i}` }))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(10);
    expect(await ledger.balance(p)).toBe(0);
  });

  it("settles a dice round: stake and payout are separate, idempotent entries", async () => {
    const p = id(); await ledger.openWallet(p, 1000);
    const rng = new SeededRandom({ serverSeed: "b".repeat(64), clientSeed: "t", nonce: 1 });
    const res = await playDiceRound(pool, rng, p, "r1", { stake: 100, target: 5000, direction: "under" });
    expect(await ledger.balance(p)).toBe(1000 - 100 + res.payout);
    // Replaying the same round id with the same result must not charge or pay twice.
    const rng2 = new SeededRandom({ serverSeed: "b".repeat(64), clientSeed: "t", nonce: 1 });
    await playDiceRound(pool, rng2, p, "r1", { stake: 100, target: 5000, direction: "under" });
    expect(await ledger.balance(p)).toBe(1000 - 100 + res.payout);
  });

  it("settles crash rounds and the books audit clean after many rounds", async () => {
    const players = Array.from({ length: 5 }, id);
    for (const p of players) await ledger.openWallet(p, 5000);
    let n = 0;
    for (const p of players) {
      for (let i = 0; i < 20; i++) {
        const rng = new SeededRandom({ serverSeed: "c".repeat(64), clientSeed: p, nonce: i });
        await playCrashRound(pool, rng, p, `${p}:c${i}`, { stake: 10, cashoutAt: 200 });
        await playDiceRound(pool, rng, p, `${p}:d${i}`, { stake: 10, target: 4000, direction: "over" });
        n += 2;
      }
    }
    expect(n).toBe(200);
    expect(await ledger.audit()).toEqual([]);
  });

  it("audit detects tampering that bypasses the triggers", async () => {
    const p = id(); await ledger.openWallet(p, 10);
    const client = await pool.connect();
    try {
      await client.query("ALTER TABLE ledger_balances DISABLE TRIGGER ALL");
      await client.query("UPDATE ledger_balances SET balance = balance + 5 WHERE account_id = (SELECT id FROM ledger_accounts WHERE owner_ref = $1)", [p]);
      const problems = await ledger.audit();
      expect(problems.some((x) => x.includes("cached balance"))).toBe(true);
      await client.query("UPDATE ledger_balances SET balance = balance - 5 WHERE account_id = (SELECT id FROM ledger_accounts WHERE owner_ref = $1)", [p]);
    } finally { client.release(); }
    expect(await ledger.audit()).toEqual([]);
  });
});
