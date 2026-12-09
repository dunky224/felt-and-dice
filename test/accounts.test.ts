import { beforeEach, describe, expect, it } from 'vitest';
import { AccountService, DAILY_TOP_UP, STARTING_BALANCE } from '../src/accounts/service.js';
import { InMemoryAccountStore } from '../src/accounts/store.js';
import { ageOn } from '../src/accounts/age.js';
import type { LedgerEntry, LedgerPort, Mailer } from '../src/accounts/ports.js';

class FakeLedger implements LedgerPort {
  entries: LedgerEntry[] = [];
  keys = new Map<string, LedgerEntry>();
  async credit(i: { accountId: string; amount: number; reason: 'signup_grant' | 'daily_topup'; idempotencyKey: string }) {
    let e = this.keys.get(i.idempotencyKey);
    if (!e) {
      e = { id: String(this.entries.length + 1), accountId: i.accountId, amount: i.amount, reason: i.reason, createdAt: new Date() };
      this.entries.push(e);
      this.keys.set(i.idempotencyKey, e);
    }
    return { entryId: e.id, balanceAfter: await this.getBalance(i.accountId) };
  }
  async getBalance(id: string) { return this.entries.filter((e) => e.accountId === id).reduce((n, e) => n + e.amount, 0); }
  async listEntries(id: string) { return this.entries.filter((e) => e.accountId === id); }
}
class FakeMailer implements Mailer {
  sent: { to: string; token: string }[] = [];
  async sendPasswordReset(to: string, token: string) { this.sent.push({ to, token }); }
}

let now = new Date('2026-12-09T10:00:00Z');
const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
const PW = 'correct horse battery';
let store: InMemoryAccountStore, ledger: FakeLedger, mailer: FakeMailer, svc: AccountService;

const signUp = (over: Partial<Parameters<AccountService['signUp']>[0]> = {}) =>
  svc.signUp({ email: 'a@example.com', password: PW, displayName: 'Ace', dateOfBirth: '1990-05-01', ...over });

beforeEach(() => {
  now = new Date('2026-12-09T10:00:00Z');
  store = new InMemoryAccountStore(); ledger = new FakeLedger(); mailer = new FakeMailer();
  svc = new AccountService(store, ledger, mailer, { now: () => now });
});

describe('age gate', () => {
  it('computes age around birthdays', () => {
    expect(ageOn('2008-12-09', now)).toBe(18);
    expect(ageOn('2008-12-10', now)).toBe(17);
    expect(ageOn('2026-12-10', now)).toBeNull();
    expect(ageOn('2001-02-30', now)).toBeNull();
  });
  it('rejects under 18 and stores nothing', async () => {
    await expect(signUp({ dateOfBirth: '2008-12-10' })).rejects.toMatchObject({ code: 'underage' });
    expect(store.accounts.size).toBe(0);
    expect(ledger.entries).toHaveLength(0);
  });
  it('accepts someone who turns 18 today', async () => {
    await expect(signUp({ dateOfBirth: '2008-12-09' })).resolves.toBeDefined();
  });
});

describe('sign-up and login', () => {
  it('grants the starting balance once and hashes the password', async () => {
    const { accountId } = await signUp();
    expect(await ledger.getBalance(accountId)).toBe(STARTING_BALANCE);
    expect(store.accounts.get(accountId)!.passwordHash).not.toContain(PW);
  });
  it('rejects duplicate email, bad email, weak password', async () => {
    await signUp();
    await expect(signUp({ email: 'A@Example.com' })).rejects.toMatchObject({ code: 'email_taken' });
    await expect(signUp({ email: 'nope' })).rejects.toMatchObject({ code: 'invalid_email' });
    await expect(signUp({ email: 'b@example.com', password: 'short' })).rejects.toMatchObject({ code: 'weak_password' });
  });
  it('logs in, authenticates and logs out', async () => {
    const { accountId } = await signUp();
    const { token } = await svc.logIn('A@example.com', PW);
    expect(await svc.authenticate(token)).toBe(accountId);
    await svc.logOut(token);
    await expect(svc.authenticate(token)).rejects.toMatchObject({ code: 'invalid_session' });
  });
  it('locks after repeated failures', async () => {
    await signUp();
    for (let i = 0; i < 5; i++) await expect(svc.logIn('a@example.com', 'wrong-password')).rejects.toMatchObject({ code: 'invalid_credentials' });
    await expect(svc.logIn('a@example.com', PW)).rejects.toMatchObject({ code: 'locked' });
    advance(16 * 60_000);
    await expect(svc.logIn('a@example.com', PW)).resolves.toBeDefined();
  });
});

describe('password reset', () => {
  it('does not reveal unknown emails', async () => {
    await expect(svc.requestPasswordReset('nobody@example.com')).resolves.toBeUndefined();
    expect(mailer.sent).toHaveLength(0);
  });
  it('resets once, signs out other sessions, and expires', async () => {
    await signUp();
    const { token: session } = await svc.logIn('a@example.com', PW);
    await svc.requestPasswordReset('a@example.com');
    const reset = mailer.sent[0]!.token;
    await svc.resetPassword(reset, 'a brand new password');
    await expect(svc.authenticate(session)).rejects.toMatchObject({ code: 'invalid_session' });
    await expect(svc.logIn('a@example.com', PW)).rejects.toMatchObject({ code: 'invalid_credentials' });
    await expect(svc.logIn('a@example.com', 'a brand new password')).resolves.toBeDefined();
    await expect(svc.resetPassword(reset, 'another new password')).rejects.toMatchObject({ code: 'invalid_token' });
    await svc.requestPasswordReset('a@example.com');
    advance(61 * 60_000);
    await expect(svc.resetPassword(mailer.sent[1]!.token, 'yet another password')).rejects.toMatchObject({ code: 'invalid_token' });
  });
});

describe('daily top-up', () => {
  it('is fixed, once per UTC day, and credits via the ledger', async () => {
    const { accountId } = await signUp();
    const r = await svc.claimDailyTopUp(accountId);
    expect(r).toEqual({ amount: DAILY_TOP_UP, balanceAfter: STARTING_BALANCE + DAILY_TOP_UP });
    await expect(svc.claimDailyTopUp(accountId)).rejects.toMatchObject({ code: 'already_claimed' });
    advance(24 * 3600_000);
    expect((await svc.claimDailyTopUp(accountId)).amount).toBe(DAILY_TOP_UP);
  });
});

describe('play time and reminder', () => {
  it('counts heartbeats but not idle gaps', async () => {
    await signUp();
    const { token } = await svc.logIn('a@example.com', PW);
    advance(60_000); await svc.heartbeat(token);
    advance(60_000); await svc.heartbeat(token);
    advance(20 * 60_000); await svc.heartbeat(token); // idle gap ignored
    expect(await svc.getPlayTime(token)).toEqual({ todayMs: 120_000, currentSessionMs: 120_000 });
  });
  it('shows a neutral reminder after the chosen length and resets on acknowledge', async () => {
    const { accountId } = await signUp();
    const { token } = await svc.logIn('a@example.com', PW);
    expect((await svc.checkReminder(token)).enabled).toBe(false);
    await expect(svc.setReminder(accountId, 5)).rejects.toMatchObject({ code: 'invalid_setting' });
    await svc.setReminder(accountId, 15);
    for (let i = 0; i < 16; i++) { advance(60_000); await svc.heartbeat(token); }
    const r = await svc.checkReminder(token);
    expect(r.due).toBe(true);
    expect(r.message).toContain('break');
    await svc.acknowledgeReminder(accountId);
    expect((await svc.checkReminder(token)).due).toBe(false);
    await svc.setReminder(accountId, null);
    expect((await svc.checkReminder(token)).enabled).toBe(false);
  });
});

describe('export and deletion', () => {
  it('exports data without secrets', async () => {
    const { accountId } = await signUp();
    const data = JSON.stringify(await svc.exportData(accountId));
    expect(data).toContain('a@example.com');
    expect(data).toContain('signup_grant');
    expect(data).not.toContain('scrypt$');
  });
  it('deletes after password check and removes personal data', async () => {
    const { accountId } = await signUp();
    const { token } = await svc.logIn('a@example.com', PW);
    await expect(svc.deleteAccount(accountId, 'wrong-password')).rejects.toMatchObject({ code: 'invalid_credentials' });
    await svc.deleteAccount(accountId, PW);
    expect(store.accounts.size).toBe(0);
    await expect(svc.authenticate(token)).rejects.toMatchObject({ code: 'invalid_session' });
    await expect(svc.logIn('a@example.com', PW)).rejects.toMatchObject({ code: 'invalid_credentials' });
  });
});
