import { randomUUID } from 'node:crypto';
import { ageOn, MIN_AGE } from './age.js';
import { hashPassword, hashToken, newToken, verifyPassword } from './passwords.js';
import type { AccountStore } from './store.js';
import { systemClock, type Clock, type LedgerPort, type Mailer } from './ports.js';
import { AccountError, type Account } from './types.js';

/** Fixed amounts. Deliberately constants: no streaks, no scaling with losses or play time. */
export const STARTING_BALANCE = 1000;
export const DAILY_TOP_UP = 200;

const SESSION_TTL_MS = 30 * 24 * 3600_000;
const RESET_TTL_MS = 60 * 60_000;
const MAX_FAILED_LOGINS = 5;
const LOCK_MS = 15 * 60_000;
/** Heartbeat gaps longer than this are idle time and are not counted as play. */
export const IDLE_GAP_MS = 5 * 60_000;
export const MIN_REMINDER_MINUTES = 15;
export const MAX_REMINDER_MINUTES = 480;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

export interface PlayTime {
  todayMs: number;
  currentSessionMs: number;
}
export interface ReminderStatus {
  enabled: boolean;
  due: boolean;
  /** Neutral wording only: no urging to keep playing or to come back. */
  message: string | null;
}

export class AccountService {
  constructor(
    private store: AccountStore,
    private ledger: LedgerPort,
    private mailer: Mailer,
    private clock: Clock = systemClock,
  ) {}

  async signUp(input: { email: string; password: string; displayName: string; dateOfBirth: string }): Promise<{ accountId: string }> {
    const now = this.clock.now();
    const email = input.email.trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw new AccountError('invalid_email', 'Enter a valid email address.');
    const age = ageOn(input.dateOfBirth, now);
    if (age === null) throw new AccountError('invalid_dob', 'Enter a valid date of birth.');
    // Age gate runs before anything is stored: under-18s leave no account behind.
    if (age < MIN_AGE) throw new AccountError('underage', 'You must be 18 or over to play.');
    if (input.password.length < 10) throw new AccountError('weak_password', 'Password must be at least 10 characters.');
    const displayName = input.displayName.trim();
    if (displayName.length < 2 || displayName.length > 30) throw new AccountError('invalid_setting', 'Display name must be 2-30 characters.');
    if (await this.store.findByEmail(email)) throw new AccountError('email_taken', 'That email is already registered.');

    const id = randomUUID();
    await this.store.insertAccount({
      id, email, displayName,
      passwordHash: await hashPassword(input.password),
      dateOfBirth: input.dateOfBirth,
      createdAt: now,
      failedLogins: 0, lockedUntil: null, lastDailyTopUpDay: null,
      reminderMinutes: null, reminderAckAt: null,
    });
    await this.ledger.credit({ accountId: id, amount: STARTING_BALANCE, reason: 'signup_grant', idempotencyKey: `signup:${id}` });
    return { accountId: id };
  }

  async logIn(emailRaw: string, password: string): Promise<{ accountId: string; token: string }> {
    const now = this.clock.now();
    const acct = await this.store.findByEmail(emailRaw.trim().toLowerCase());
    if (!acct) {
      await hashPassword(password); // keep timing similar for unknown emails
      throw new AccountError('invalid_credentials', 'Email or password is incorrect.');
    }
    if (acct.lockedUntil && acct.lockedUntil > now) throw new AccountError('locked', 'Too many attempts. Try again later.');
    if (!(await verifyPassword(password, acct.passwordHash))) {
      const failed = acct.failedLogins + 1;
      await this.store.updateAccount(acct.id, failed >= MAX_FAILED_LOGINS
        ? { failedLogins: 0, lockedUntil: new Date(now.getTime() + LOCK_MS) }
        : { failedLogins: failed });
      throw new AccountError('invalid_credentials', 'Email or password is incorrect.');
    }
    await this.store.updateAccount(acct.id, { failedLogins: 0, lockedUntil: null, reminderAckAt: now });
    const token = newToken();
    await this.store.insertSession({
      tokenHash: hashToken(token), accountId: acct.id,
      createdAt: now, lastSeenAt: now, expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
    });
    return { accountId: acct.id, token };
  }

  async logOut(token: string): Promise<void> {
    await this.store.deleteSession(hashToken(token));
  }

  /** Resolves a session token to an account id, or throws. */
  async authenticate(token: string): Promise<string> {
    const s = await this.store.findSession(hashToken(token));
    if (!s || s.expiresAt <= this.clock.now()) throw new AccountError('invalid_session', 'Please log in again.');
    return s.accountId;
  }

  /** Always resolves the same way whether or not the email exists, so it can't be used to probe for accounts. */
  async requestPasswordReset(emailRaw: string): Promise<void> {
    const now = this.clock.now();
    const acct = await this.store.findByEmail(emailRaw.trim().toLowerCase());
    if (!acct) return;
    const token = newToken();
    await this.store.insertResetToken({
      tokenHash: hashToken(token), accountId: acct.id,
      expiresAt: new Date(now.getTime() + RESET_TTL_MS), usedAt: null,
    });
    await this.mailer.sendPasswordReset(acct.email, token);
  }

  async resetPassword(token: string, newPassword: string): Promise<void> {
    const now = this.clock.now();
    const t = await this.store.findResetToken(hashToken(token));
    if (!t || t.usedAt || t.expiresAt <= now) throw new AccountError('invalid_token', 'This reset link is invalid or has expired.');
    if (newPassword.length < 10) throw new AccountError('weak_password', 'Password must be at least 10 characters.');
    await this.store.updateAccount(t.accountId, { passwordHash: await hashPassword(newPassword), failedLogins: 0, lockedUntil: null });
    await this.store.markResetTokenUsed(t.tokenHash, now);
    await this.store.deleteSessionsFor(t.accountId); // sign out everywhere
  }

  /** Fixed top-up, once per UTC day, same amount for everyone regardless of balance or recent results. */
  async claimDailyTopUp(accountId: string): Promise<{ amount: number; balanceAfter: number }> {
    const now = this.clock.now();
    const today = dayKey(now);
    const acct = await this.mustFind(accountId);
    if (acct.lastDailyTopUpDay === today) throw new AccountError('already_claimed', 'Today\'s top-up has already been claimed.');
    const { balanceAfter } = await this.ledger.credit({
      accountId, amount: DAILY_TOP_UP, reason: 'daily_topup', idempotencyKey: `daily:${accountId}:${today}`,
    });
    await this.store.updateAccount(accountId, { lastDailyTopUpDay: today });
    return { amount: DAILY_TOP_UP, balanceAfter };
  }

  /** Called by the client every ~30s while a game screen is active. Counts time since the last beat unless idle. */
  async heartbeat(token: string): Promise<void> {
    const now = this.clock.now();
    const hash = hashToken(token);
    const s = await this.store.findSession(hash);
    if (!s || s.expiresAt <= now) throw new AccountError('invalid_session', 'Please log in again.');
    const gap = now.getTime() - s.lastSeenAt.getTime();
    if (gap > 0 && gap <= IDLE_GAP_MS) {
      await this.store.addPlayInterval({ accountId: s.accountId, sessionHash: hash, startedAt: s.lastSeenAt, endedAt: now });
    }
    await this.store.touchSession(hash, now);
  }

  async getPlayTime(token: string): Promise<PlayTime> {
    const now = this.clock.now();
    const hash = hashToken(token);
    const s = await this.store.findSession(hash);
    if (!s || s.expiresAt <= now) throw new AccountError('invalid_session', 'Please log in again.');
    const startOfDay = new Date(`${dayKey(now)}T00:00:00.000Z`);
    let todayMs = 0, currentSessionMs = 0;
    for (const i of await this.store.listPlayIntervals(s.accountId)) {
      const len = i.endedAt.getTime() - i.startedAt.getTime();
      if (i.endedAt > startOfDay) todayMs += i.startedAt >= startOfDay ? len : i.endedAt.getTime() - startOfDay.getTime();
      if (i.sessionHash === hash) currentSessionMs += len;
    }
    return { todayMs, currentSessionMs };
  }

  /** minutes = null turns reminders off. */
  async setReminder(accountId: string, minutes: number | null): Promise<void> {
    if (minutes !== null && (!Number.isInteger(minutes) || minutes < MIN_REMINDER_MINUTES || minutes > MAX_REMINDER_MINUTES)) {
      throw new AccountError('invalid_setting', `Choose between ${MIN_REMINDER_MINUTES} and ${MAX_REMINDER_MINUTES} minutes.`);
    }
    await this.store.updateAccount(accountId, { reminderMinutes: minutes, reminderAckAt: this.clock.now() });
  }

  async checkReminder(token: string): Promise<ReminderStatus> {
    const accountId = await this.authenticate(token);
    const acct = await this.mustFind(accountId);
    if (acct.reminderMinutes === null) return { enabled: false, due: false, message: null };
    const now = this.clock.now();
    const since = acct.reminderAckAt ?? acct.createdAt;
    let playedMs = 0;
    for (const i of await this.store.listPlayIntervals(accountId)) {
      if (i.endedAt > since) playedMs += i.endedAt.getTime() - Math.max(i.startedAt.getTime(), since.getTime());
    }
    void now;
    const due = playedMs >= acct.reminderMinutes * 60_000;
    return {
      enabled: true, due,
      message: due ? `You've been playing for ${acct.reminderMinutes} minutes. Take a break whenever you like.` : null,
    };
  }

  /** Player dismisses the reminder; the next one is measured from now. */
  async acknowledgeReminder(accountId: string): Promise<void> {
    await this.store.updateAccount(accountId, { reminderAckAt: this.clock.now() });
  }

  /** Requires the password again. Removes all personal data; the ledger keeps only the opaque id for audit. */
  async deleteAccount(accountId: string, password: string): Promise<void> {
    const acct = await this.mustFind(accountId);
    if (!(await verifyPassword(password, acct.passwordHash))) throw new AccountError('invalid_credentials', 'Password is incorrect.');
    await this.store.deleteAccount(accountId);
  }

  async exportData(accountId: string): Promise<object> {
    const acct = await this.mustFind(accountId);
    const intervals = await this.store.listPlayIntervals(accountId);
    return {
      exportedAt: this.clock.now().toISOString(),
      profile: { id: acct.id, email: acct.email, displayName: acct.displayName, dateOfBirth: acct.dateOfBirth, createdAt: acct.createdAt.toISOString() },
      settings: { reminderMinutes: acct.reminderMinutes },
      dailyTopUp: { lastClaimedDay: acct.lastDailyTopUpDay },
      balance: await this.ledger.getBalance(accountId),
      ledger: (await this.ledger.listEntries(accountId)).map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
      playTime: {
        totalMs: intervals.reduce((n, i) => n + (i.endedAt.getTime() - i.startedAt.getTime()), 0),
        intervals: intervals.map((i) => ({ startedAt: i.startedAt.toISOString(), endedAt: i.endedAt.toISOString() })),
      },
      // passwordHash and session/reset tokens are intentionally excluded
    };
  }

  private async mustFind(id: string): Promise<Account> {
    const a = await this.store.findById(id);
    if (!a) throw new AccountError('invalid_session', 'Account not found.');
    return a;
  }
}
