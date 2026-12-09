import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/index.js";
import {
  IdempotencyConflictError, InsufficientFundsError, MoneyLedger, houseShardFor, move, post, type AccountRef,
} from "../src/money/ledger.js";
import { formatMajor, parseMajor, toMinor } from "../src/money/units.js";
import { BACKENDS } from "./helpers/db.js";

const EXT: AccountRef = { system: "external" };

describe("units", () => {
  it("parses and formats exactly, with no floats", () => {
    expect(parseMajor("0.001", "LTC")).toBe(100_000n);
    expect(parseMajor("0.0005", "XMR")).toBe(500_000_000n);
    expect(parseMajor("21000000", "BTC")).toBe(2_100_000_000_000_000n);
    expect(parseMajor("0.00000001", "BTC")).toBe(1n);
    expect(formatMajor(100_000n, "LTC")).toBe("0.001");
    expect(formatMajor(1_000_000_000_000n, "XMR")).toBe("1.00");
    expect(formatMajor(-150n, "BTC")).toBe("-0.0000015");
  });

  it("rejects lossy or malformed amounts", () => {
    for (const bad of ["0.000000001", "-1", "1e5", "1.2.3", "", " ", "0x10", "NaN"]) {
      expect(() => parseMajor(bad, "BTC"), bad).toThrow();
    }
    expect(() => toMinor(1.5)).toThrow();
    expect(() => toMinor("1.5")).toThrow();
    expect(toMinor("-42")).toBe(-42n);
  });
});

for (const backend of BACKENDS) {
  describe(`money ledger on ${backend.name}`, () => {
    let db: Database;
    let ledger: MoneyLedger;
    let n = 0;
    const pid = () => `player_${backend.name}_${++n}`;
    const key = () => `k_${backend.name}_${++n}`;
    const deposit = (player: string, amount: bigint, k = key()) =>
      ledger.postNow({ kind: "deposit", currency: "BTC", idempotencyKey: k, legs: move(EXT, { player }, amount) });

    beforeAll(async () => {
      db = await backend.open();
      ledger = new MoneyLedger(db);
    });
    afterAll(async () => {
      await db.close();
    });

    it("derives balance from entries and records balance_after", async () => {
      const p = pid();
      await deposit(p, 5_000n);
      await deposit(p, 2_500n);
      expect(await ledger.balance({ player: p }, "BTC")).toBe(7_500n);
      expect(await ledger.balance({ player: p }, "LTC")).toBe(0n);
      const rows = (await db.query<{ b: string }>(
        `SELECT e.balance_after::text AS b FROM money_entries e JOIN money_accounts a ON a.id = e.account_id
         WHERE a.owner_ref = $1 ORDER BY e.id`, [p],
      )).rows.map((r) => r.b);
      expect(rows).toEqual(["5000", "7500"]);
    });

    it("has no mutable balance column anywhere in the money schema", async () => {
      const cols = await db.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.columns
         WHERE table_name LIKE 'money_%' AND column_name LIKE '%balance%'`,
      );
      expect(cols.rows).toEqual([{ table_name: "money_entries", column_name: "balance_after" }]);
    });

    it("is idempotent: replaying a key writes nothing and returns the original id", async () => {
      const p = pid();
      const k = key();
      const first = await deposit(p, 1_000n, k);
      const again = await deposit(p, 1_000n, k);
      const third = await deposit(p, 1_000n, k);
      expect(first.created).toBe(true);
      expect(again).toEqual({ transactionId: first.transactionId, created: false });
      expect(third.created).toBe(false);
      expect(await ledger.balance({ player: p }, "BTC")).toBe(1_000n);
    });

    it("refuses to reuse a key with a different amount, account or kind", async () => {
      const p = pid();
      const k = key();
      await deposit(p, 1_000n, k);
      await expect(deposit(p, 1_001n, k)).rejects.toBeInstanceOf(IdempotencyConflictError);
      await expect(deposit(pid(), 1_000n, k)).rejects.toBeInstanceOf(IdempotencyConflictError);
      await expect(
        ledger.postNow({ kind: "win", currency: "BTC", idempotencyKey: k, legs: move(EXT, { player: p }, 1_000n) }),
      ).rejects.toBeInstanceOf(IdempotencyConflictError);
      expect(await ledger.balance({ player: p }, "BTC")).toBe(1_000n);
    });

    it("never lets a player go negative, and writes nothing when refused", async () => {
      const p = pid();
      await deposit(p, 100n);
      const shard = houseShardFor(p);
      await expect(
        ledger.postNow({ kind: "bet", currency: "BTC", idempotencyKey: key(), legs: move({ player: p }, { system: "house", shard }, 101n) }),
      ).rejects.toBeInstanceOf(InsufficientFundsError);
      expect(await ledger.balance({ player: p }, "BTC")).toBe(100n);
      await ledger.postNow({ kind: "bet", currency: "BTC", idempotencyKey: key(), legs: move({ player: p }, { system: "house", shard }, 100n) });
      expect(await ledger.balance({ player: p }, "BTC")).toBe(0n);
    });

    it("lets house and external accounts go negative (they represent the outside world)", async () => {
      const p = pid();
      await ledger.postNow({ kind: "win", currency: "LTC", idempotencyKey: key(), legs: move({ system: "house", shard: 3 }, { player: p }, 50n) });
      expect(await ledger.balance({ system: "house", shard: 3 }, "LTC")).toBe(-50n);
    });

    it("rejects malformed transactions before touching the database", async () => {
      const p = pid();
      const bad = [
        { legs: [{ account: EXT, amount: -5n }, { account: { player: p }, amount: 4n }] },
        { legs: [{ account: EXT, amount: 0n }, { account: { player: p }, amount: 0n }] },
        { legs: [{ account: { player: p }, amount: 5n }] },
        { legs: [{ account: { player: p }, amount: -5n }, { account: { player: p }, amount: 5n }] },
        { legs: [{ account: EXT, amount: -1.5 as unknown as bigint }, { account: { player: p }, amount: 1.5 as unknown as bigint }] },
        { legs: move({ system: "house", shard: 99 }, { player: p }, 5n) },
        { legs: move({ system: "fees", shard: 1 }, { player: p }, 5n) },
      ];
      for (const b of bad) {
        await expect(ledger.postNow({ kind: "deposit", currency: "BTC", idempotencyKey: key(), legs: b.legs })).rejects.toThrow();
      }
      await expect(ledger.postNow({ kind: "deposit", currency: "DOGE" as never, idempotencyKey: key(), legs: move(EXT, { player: p }, 5n) })).rejects.toThrow();
      await expect(ledger.postNow({ kind: "deposit", currency: "BTC", idempotencyKey: "", legs: move(EXT, { player: p }, 5n) })).rejects.toThrow();
      expect(await ledger.balance({ player: p }, "BTC")).toBe(0n);
    });

    it("the database itself rejects an unbalanced transaction at commit", async () => {
      await expect(
        db.transaction(async (tx) => {
          const t = await tx.query<{ id: string }>(
            `INSERT INTO money_transactions (kind, currency, idempotency_key) VALUES ('house_adjustment', 'BTC', $1) RETURNING id::text AS id`, [key()],
          );
          const acct = await tx.query<{ id: string }>(`SELECT id::text AS id FROM money_accounts WHERE kind = 'fees' AND currency = 'BTC'`);
          await tx.query(`INSERT INTO money_entries (transaction_id, account_id, amount, balance_after) VALUES ($1, $2, 777, 0)`, [t.rows[0]!.id, acct.rows[0]!.id]);
        }),
      ).rejects.toThrow(/unbalanced/);
      await expect(
        db.transaction(async (tx) => {
          await tx.query(`INSERT INTO money_transactions (kind, currency, idempotency_key) VALUES ('house_adjustment', 'BTC', $1)`, [key()]);
        }),
      ).rejects.toThrow(/unbalanced/);
      expect((await ledger.audit()).ok).toBe(true);
    });

    it("the database rejects an entry whose account is in another currency", async () => {
      await expect(
        db.transaction(async (tx) => {
          const t = await tx.query<{ id: string }>(
            `INSERT INTO money_transactions (kind, currency, idempotency_key) VALUES ('house_adjustment', 'BTC', $1) RETURNING id::text AS id`, [key()],
          );
          const ltc = await tx.query<{ id: string }>(`SELECT id::text AS id FROM money_accounts WHERE kind = 'fees' AND currency = 'LTC'`);
          const btc = await tx.query<{ id: string }>(`SELECT id::text AS id FROM money_accounts WHERE kind = 'external' AND currency = 'BTC'`);
          await tx.query(`INSERT INTO money_entries (transaction_id, account_id, amount, balance_after) VALUES ($1, $2, 5, 0)`, [t.rows[0]!.id, ltc.rows[0]!.id]);
          await tx.query(`INSERT INTO money_entries (transaction_id, account_id, amount, balance_after) VALUES ($1, $2, -5, 0)`, [t.rows[0]!.id, btc.rows[0]!.id]);
        }),
      ).rejects.toThrow(/currency mismatch/);
    });

    it("ignores a forged balance_after and computes it under lock", async () => {
      const p = pid();
      await deposit(p, 10n);
      await db.transaction(async (tx) => {
        const t = await tx.query<{ id: string }>(
          `INSERT INTO money_transactions (kind, currency, idempotency_key) VALUES ('deposit', 'BTC', $1) RETURNING id::text AS id`, [key()],
        );
        const pl = await tx.query<{ id: string }>(`SELECT id::text AS id FROM money_accounts WHERE owner_ref = $1 AND currency = 'BTC'`, [p]);
        const ex = await tx.query<{ id: string }>(`SELECT id::text AS id FROM money_accounts WHERE kind = 'external' AND currency = 'BTC'`);
        await tx.query(`INSERT INTO money_entries (transaction_id, account_id, amount, balance_after) VALUES ($1, $2, 5, 999999)`, [t.rows[0]!.id, pl.rows[0]!.id]);
        await tx.query(`INSERT INTO money_entries (transaction_id, account_id, amount, balance_after) VALUES ($1, $2, -5, 999999)`, [t.rows[0]!.id, ex.rows[0]!.id]);
      });
      expect(await ledger.balance({ player: p }, "BTC")).toBe(15n);
      expect((await ledger.audit()).ok).toBe(true);
    });

    it("is append-only: update, delete and truncate are refused", async () => {
      const p = pid();
      await deposit(p, 10n);
      await expect(db.query("UPDATE money_entries SET amount = 999 WHERE id = (SELECT max(id) FROM money_entries)")).rejects.toThrow(/append-only/);
      await expect(db.query("DELETE FROM money_entries")).rejects.toThrow(/append-only/);
      await expect(db.query("TRUNCATE money_entries")).rejects.toThrow(/append-only/);
      await expect(db.query("UPDATE money_transactions SET kind = 'win'")).rejects.toThrow(/append-only/);
      await expect(db.query("DELETE FROM money_accounts")).rejects.toThrow(/append-only/);
      expect(await ledger.balance({ player: p }, "BTC")).toBe(10n);
    });

    it("rolls back every leg of a multi-step operation if one step fails", async () => {
      const p = pid();
      await deposit(p, 100n);
      await expect(
        db.transaction(async (tx) => {
          await post(tx, { kind: "bet", currency: "BTC", idempotencyKey: key(), legs: move({ player: p }, { system: "house" }, 60n) });
          await post(tx, { kind: "bet", currency: "BTC", idempotencyKey: key(), legs: move({ player: p }, { system: "house" }, 60n) });
        }),
      ).rejects.toBeInstanceOf(InsufficientFundsError);
      expect(await ledger.balance({ player: p }, "BTC")).toBe(100n);
    });

    it.runIf(backend.name === "postgres")("serialises concurrent bets: never overspends under parallel load", async () => {
      const p = pid();
      await deposit(p, 200n);
      const results = await Promise.allSettled(
        Array.from({ length: 50 }, () =>
          ledger.postNow({ kind: "bet", currency: "BTC", idempotencyKey: key(), legs: move({ player: p }, { system: "house", shard: houseShardFor(p) }, 10n) }),
        ),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(20);
      expect(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason instanceof InsufficientFundsError)).toBe(true);
      expect(await ledger.balance({ player: p }, "BTC")).toBe(0n);
      expect((await ledger.audit()).ok).toBe(true);
    });

    it.runIf(backend.name === "postgres")("concurrent replays of one key credit exactly once", async () => {
      const p = pid();
      const k = key();
      const results = await Promise.all(Array.from({ length: 20 }, () => deposit(p, 500n, k)));
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(await ledger.balance({ player: p }, "BTC")).toBe(500n);
    });

    it("keeps every invariant through 600 random operations (model check)", async () => {
      const players = Array.from({ length: 8 }, pid);
      const model = new Map<string, bigint>();
      const currencies = ["BTC", "LTC", "XMR"] as const;
      let seed = 12345;
      const rnd = (m: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % m);
      const usedKeys: { k: string; c: (typeof currencies)[number]; p: string; amt: bigint }[] = [];
      for (let i = 0; i < 600; i++) {
        const p = players[rnd(players.length)]!;
        const c = currencies[rnd(3)]!;
        const mk = `${p}:${c}`;
        const bal = model.get(mk) ?? 0n;
        const op = rnd(10);
        if (op < 3) {
          const amt = BigInt(1 + rnd(10_000));
          const k = key();
          await ledger.postNow({ kind: "deposit", currency: c, idempotencyKey: k, legs: move(EXT, { player: p }, amt) });
          usedKeys.push({ k, c, p, amt });
          model.set(mk, bal + amt);
        } else if (op < 6) {
          const amt = BigInt(1 + rnd(12_000));
          const shard = houseShardFor(p);
          const r = ledger.postNow({ kind: "bet", currency: c, idempotencyKey: key(), legs: move({ player: p }, { system: "house", shard }, amt) });
          if (amt > bal) await expect(r).rejects.toBeInstanceOf(InsufficientFundsError);
          else { await r; model.set(mk, bal - amt); }
        } else if (op < 8) {
          const amt = BigInt(1 + rnd(20_000));
          await ledger.postNow({ kind: "win", currency: c, idempotencyKey: key(), legs: move({ system: "house", shard: rnd(16) }, { player: p }, amt) });
          model.set(mk, bal + amt);
        } else if (usedKeys.length) {
          const u = usedKeys[rnd(usedKeys.length)]!;
          const r = await ledger.postNow({ kind: "deposit", currency: u.c, idempotencyKey: u.k, legs: move(EXT, { player: u.p }, u.amt) });
          expect(r.created).toBe(false);
        }
      }
      for (const p of players) for (const c of currencies) {
        expect(await ledger.balance({ player: p }, c)).toBe(model.get(`${p}:${c}`) ?? 0n);
      }
      const audit = await ledger.audit();
      expect(audit.problems).toEqual([]);
    });
  });
}
