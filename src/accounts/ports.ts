/**
 * Ports the accounts module codes against. The engine thread owns the real
 * ledger; this module only needs these operations.
 */
export interface LedgerEntry {
  id: string;
  accountId: string;
  amount: number; // signed, whole chips
  reason: string;
  createdAt: Date;
}

export interface LedgerPort {
  /** Credit chips. Must be idempotent on idempotencyKey (same key => same entry, no double credit). */
  credit(input: {
    accountId: string;
    amount: number;
    reason: 'signup_grant' | 'daily_topup';
    idempotencyKey: string;
  }): Promise<{ entryId: string; balanceAfter: number }>;
  getBalance(accountId: string): Promise<number>;
  listEntries(accountId: string): Promise<LedgerEntry[]>;
}

/** Delivers reset tokens. The email provider implementation lives outside this module. */
export interface Mailer {
  sendPasswordReset(to: string, token: string): Promise<void>;
}

export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };
