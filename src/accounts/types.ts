export interface Account {
  id: string;
  email: string; // normalised lower-case
  displayName: string;
  passwordHash: string;
  dateOfBirth: string; // YYYY-MM-DD, kept only to evidence the age gate
  createdAt: Date;
  failedLogins: number;
  lockedUntil: Date | null;
  lastDailyTopUpDay: string | null; // YYYY-MM-DD UTC
  reminderMinutes: number | null; // null = reminders off
  reminderAckAt: Date | null;
}
export interface Session {
  tokenHash: string;
  accountId: string;
  createdAt: Date;
  expiresAt: Date;
  lastSeenAt: Date;
}
export interface ResetToken {
  tokenHash: string;
  accountId: string;
  expiresAt: Date;
  usedAt: Date | null;
}
/** One counted slice of active play time. */
export interface PlayInterval {
  accountId: string;
  sessionHash: string;
  startedAt: Date;
  endedAt: Date;
}

export type AccountErrorCode =
  | 'underage' | 'invalid_email' | 'weak_password' | 'invalid_dob' | 'email_taken'
  | 'invalid_credentials' | 'locked' | 'invalid_token' | 'invalid_session'
  | 'already_claimed' | 'invalid_setting';

export class AccountError extends Error {
  constructor(public code: AccountErrorCode, message: string) {
    super(message);
  }
}
