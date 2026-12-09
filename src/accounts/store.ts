import type { Account, PlayInterval, ResetToken, Session } from './types.js';

export interface AccountStore {
  insertAccount(a: Account): Promise<void>;
  findByEmail(email: string): Promise<Account | null>;
  findById(id: string): Promise<Account | null>;
  updateAccount(id: string, patch: Partial<Account>): Promise<void>;
  deleteAccount(id: string): Promise<void>; // cascades sessions, tokens, play intervals
  insertSession(s: Session): Promise<void>;
  findSession(tokenHash: string): Promise<Session | null>;
  touchSession(tokenHash: string, at: Date): Promise<void>;
  deleteSession(tokenHash: string): Promise<void>;
  deleteSessionsFor(accountId: string): Promise<void>;
  insertResetToken(t: ResetToken): Promise<void>;
  findResetToken(tokenHash: string): Promise<ResetToken | null>;
  markResetTokenUsed(tokenHash: string, at: Date): Promise<void>;
  addPlayInterval(i: PlayInterval): Promise<void>;
  listPlayIntervals(accountId: string): Promise<PlayInterval[]>;
}

/** Reference implementation for tests and local dev. A Postgres version follows migrations/002_accounts.sql. */
export class InMemoryAccountStore implements AccountStore {
  accounts = new Map<string, Account>();
  sessions = new Map<string, Session>();
  tokens = new Map<string, ResetToken>();
  intervals: PlayInterval[] = [];

  async insertAccount(a: Account) { this.accounts.set(a.id, { ...a }); }
  async findByEmail(email: string) {
    for (const a of this.accounts.values()) if (a.email === email) return { ...a };
    return null;
  }
  async findById(id: string) { const a = this.accounts.get(id); return a ? { ...a } : null; }
  async updateAccount(id: string, patch: Partial<Account>) {
    const a = this.accounts.get(id);
    if (a) this.accounts.set(id, { ...a, ...patch });
  }
  async deleteAccount(id: string) {
    this.accounts.delete(id);
    await this.deleteSessionsFor(id);
    for (const [k, t] of this.tokens) if (t.accountId === id) this.tokens.delete(k);
    this.intervals = this.intervals.filter((i) => i.accountId !== id);
  }
  async insertSession(s: Session) { this.sessions.set(s.tokenHash, { ...s }); }
  async findSession(h: string) { const s = this.sessions.get(h); return s ? { ...s } : null; }
  async touchSession(h: string, at: Date) { const s = this.sessions.get(h); if (s) s.lastSeenAt = at; }
  async deleteSession(h: string) { this.sessions.delete(h); }
  async deleteSessionsFor(id: string) {
    for (const [k, s] of this.sessions) if (s.accountId === id) this.sessions.delete(k);
  }
  async insertResetToken(t: ResetToken) { this.tokens.set(t.tokenHash, { ...t }); }
  async findResetToken(h: string) { const t = this.tokens.get(h); return t ? { ...t } : null; }
  async markResetTokenUsed(h: string, at: Date) { const t = this.tokens.get(h); if (t) t.usedAt = at; }
  async addPlayInterval(i: PlayInterval) { this.intervals.push({ ...i }); }
  async listPlayIntervals(id: string) {
    return this.intervals.filter((i) => i.accountId === id).map((i) => ({ ...i }));
  }
}
