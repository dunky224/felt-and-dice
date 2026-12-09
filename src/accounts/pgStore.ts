import type { Pool } from "pg";
import type { AccountStore } from "./store.js";
import type { Account, PlayInterval, ResetToken, Session } from "./types.js";

const toAccount = (r: any): Account => ({
  id: r.id, email: r.email, displayName: r.display_name, passwordHash: r.password_hash,
  dateOfBirth: r.date_of_birth, createdAt: r.created_at, failedLogins: r.failed_logins, lockedUntil: r.locked_until,
  lastDailyTopUpDay: r.last_daily_topup_day, reminderMinutes: r.reminder_minutes, reminderAckAt: r.reminder_ack_at,
});

const COLUMNS: Record<keyof Account, string> = {
  id: "id", email: "email", displayName: "display_name", passwordHash: "password_hash", dateOfBirth: "date_of_birth",
  createdAt: "created_at", failedLogins: "failed_logins", lockedUntil: "locked_until",
  lastDailyTopUpDay: "last_daily_topup_day", reminderMinutes: "reminder_minutes", reminderAckAt: "reminder_ack_at",
};

const ACCOUNT_SELECT = `SELECT id, email, display_name, password_hash, to_char(date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
  created_at, failed_logins, locked_until, to_char(last_daily_topup_day, 'YYYY-MM-DD') AS last_daily_topup_day,
  reminder_minutes, reminder_ack_at FROM accounts`;

export class PgAccountStore implements AccountStore {
  constructor(private readonly pool: Pool) {}

  async insertAccount(a: Account) {
    await this.pool.query(
      `INSERT INTO accounts (id, email, display_name, password_hash, date_of_birth, created_at, failed_logins, locked_until,
        last_daily_topup_day, reminder_minutes, reminder_ack_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [a.id, a.email, a.displayName, a.passwordHash, a.dateOfBirth, a.createdAt, a.failedLogins, a.lockedUntil,
        a.lastDailyTopUpDay, a.reminderMinutes, a.reminderAckAt],
    );
  }
  async findByEmail(email: string) {
    const r = await this.pool.query(`${ACCOUNT_SELECT} WHERE email = $1`, [email]);
    return r.rows[0] ? toAccount(r.rows[0]) : null;
  }
  async findById(id: string) {
    const r = await this.pool.query(`${ACCOUNT_SELECT} WHERE id = $1`, [id]);
    return r.rows[0] ? toAccount(r.rows[0]) : null;
  }
  async updateAccount(id: string, patch: Partial<Account>) {
    const keys = (Object.keys(patch) as (keyof Account)[]).filter((k) => k in COLUMNS && k !== "id");
    if (keys.length === 0) return;
    const sets = keys.map((k, i) => `${COLUMNS[k]} = $${i + 2}`).join(", ");
    await this.pool.query(`UPDATE accounts SET ${sets} WHERE id = $1`, [id, ...keys.map((k) => patch[k] ?? null)]);
  }
  async deleteAccount(id: string) {
    await this.pool.query("DELETE FROM accounts WHERE id = $1", [id]); // sessions, tokens, intervals cascade
  }
  async insertSession(s: Session) {
    await this.pool.query(
      "INSERT INTO sessions (token_hash, account_id, created_at, expires_at, last_seen_at) VALUES ($1,$2,$3,$4,$5)",
      [s.tokenHash, s.accountId, s.createdAt, s.expiresAt, s.lastSeenAt],
    );
  }
  async findSession(h: string) {
    const r = await this.pool.query("SELECT * FROM sessions WHERE token_hash = $1", [h]);
    const x = r.rows[0];
    return x ? { tokenHash: x.token_hash, accountId: x.account_id, createdAt: x.created_at, expiresAt: x.expires_at, lastSeenAt: x.last_seen_at } : null;
  }
  async touchSession(h: string, at: Date) {
    await this.pool.query("UPDATE sessions SET last_seen_at = $2 WHERE token_hash = $1", [h, at]);
  }
  async deleteSession(h: string) {
    await this.pool.query("DELETE FROM sessions WHERE token_hash = $1", [h]);
  }
  async deleteSessionsFor(id: string) {
    await this.pool.query("DELETE FROM sessions WHERE account_id = $1", [id]);
  }
  async insertResetToken(t: ResetToken) {
    await this.pool.query("INSERT INTO password_reset_tokens (token_hash, account_id, expires_at, used_at) VALUES ($1,$2,$3,$4)", [t.tokenHash, t.accountId, t.expiresAt, t.usedAt]);
  }
  async findResetToken(h: string) {
    const r = await this.pool.query("SELECT * FROM password_reset_tokens WHERE token_hash = $1", [h]);
    const x = r.rows[0];
    return x ? { tokenHash: x.token_hash, accountId: x.account_id, expiresAt: x.expires_at, usedAt: x.used_at } : null;
  }
  async markResetTokenUsed(h: string, at: Date) {
    await this.pool.query("UPDATE password_reset_tokens SET used_at = $2 WHERE token_hash = $1", [h, at]);
  }
  async addPlayInterval(i: PlayInterval) {
    await this.pool.query("INSERT INTO play_intervals (account_id, session_hash, started_at, ended_at) VALUES ($1,$2,$3,$4)", [i.accountId, i.sessionHash, i.startedAt, i.endedAt]);
  }
  async listPlayIntervals(id: string) {
    const r = await this.pool.query("SELECT account_id, session_hash, started_at, ended_at FROM play_intervals WHERE account_id = $1 ORDER BY started_at", [id]);
    return r.rows.map((x) => ({ accountId: x.account_id, sessionHash: x.session_hash, startedAt: x.started_at, endedAt: x.ended_at }));
  }
}
