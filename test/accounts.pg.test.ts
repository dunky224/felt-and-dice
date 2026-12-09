import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { AccountService, DAILY_TOP_UP, STARTING_BALANCE } from "../src/accounts/service.js";
import { PgAccountStore } from "../src/accounts/pgStore.js";
import { PgLedgerPort } from "../src/ledger/port.js";
import { ChipLedger } from "../src/ledger/index.js";

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

d("accounts on PostgreSQL with the chip ledger", () => {
  let pool: pg.Pool;
  let svc: AccountService;
  let now = new Date("2026-12-09T10:00:00Z");
  const sent: { to: string; token: string }[] = [];

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url! });
    await pool.query("DROP TABLE IF EXISTS play_intervals, password_reset_tokens, sessions, accounts, ledger_entries, ledger_transactions, ledger_balances, ledger_accounts CASCADE");
    for (const f of ["001_ledger.sql", "002_accounts.sql"]) await pool.query(readFileSync(new URL(`../db/migrations/${f}`, import.meta.url), "utf8"));
    svc = new AccountService(new PgAccountStore(pool), new PgLedgerPort(pool), { sendPasswordReset: async (to, token) => { sent.push({ to, token }); } }, { now: () => now });
  });
  afterAll(async () => { await pool.end(); });

  const PW = "correct horse battery";
  it("signs up with the starting balance, once, and rejects under-18s", async () => {
    await expect(svc.signUp({ email: "kid@example.com", password: PW, displayName: "Kid", dateOfBirth: "2012-01-01" })).rejects.toMatchObject({ code: "underage" });
    const { accountId } = await svc.signUp({ email: "a@example.com", password: PW, displayName: "Ace", dateOfBirth: "1990-05-01" });
    expect(await new PgLedgerPort(pool).getBalance(accountId)).toBe(STARTING_BALANCE);
    expect((await pool.query("SELECT count(*) FROM accounts WHERE email = 'kid@example.com'")).rows[0].count).toBe("0");
  });

  it("logs in, claims one top-up per day, and the ledger audits clean", async () => {
    const { accountId } = await svc.logIn("a@example.com", PW);
    const first = await svc.claimDailyTopUp(accountId);
    expect(first).toEqual({ amount: DAILY_TOP_UP, balanceAfter: STARTING_BALANCE + DAILY_TOP_UP });
    await expect(svc.claimDailyTopUp(accountId)).rejects.toMatchObject({ code: "already_claimed" });
    now = new Date("2026-12-10T10:00:00Z");
    expect((await svc.claimDailyTopUp(accountId)).balanceAfter).toBe(STARTING_BALANCE + 2 * DAILY_TOP_UP);
    expect(await new ChipLedger(pool).audit()).toEqual([]);
  });

  it("exports data including the ledger, then deletes personal data but keeps anonymous ledger rows", async () => {
    const { accountId, token } = await svc.logIn("a@example.com", PW);
    const data: any = await svc.exportData(accountId);
    expect(data.profile.email).toBe("a@example.com");
    expect(data.ledger.length).toBe(3);
    expect(data.balance).toBe(STARTING_BALANCE + 2 * DAILY_TOP_UP);
    expect(JSON.stringify(data)).not.toContain("scrypt$");
    await svc.heartbeat(token);
    await expect(svc.deleteAccount(accountId, "wrong password")).rejects.toMatchObject({ code: "invalid_credentials" });
    await svc.deleteAccount(accountId, PW);
    expect((await pool.query("SELECT count(*) FROM accounts WHERE id = $1", [accountId])).rows[0].count).toBe("0");
    expect((await pool.query("SELECT count(*) FROM sessions WHERE account_id = $1", [accountId])).rows[0].count).toBe("0");
    expect(await new ChipLedger(pool).audit()).toEqual([]);
  });

  it("resets a password through a one-time token", async () => {
    await svc.signUp({ email: "b@example.com", password: PW, displayName: "Bea", dateOfBirth: "1985-03-03" });
    await svc.requestPasswordReset("b@example.com");
    const { token } = sent.at(-1)!;
    await svc.resetPassword(token, "a brand new passphrase");
    await expect(svc.resetPassword(token, "another passphrase here")).rejects.toMatchObject({ code: "invalid_token" });
    await expect(svc.logIn("b@example.com", PW)).rejects.toMatchObject({ code: "invalid_credentials" });
    await expect(svc.logIn("b@example.com", "a brand new passphrase")).resolves.toBeDefined();
  });
});
