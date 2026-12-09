-- Accounts module. The chip ledger is owned by the engine; ledger rows reference account id only
-- (no FK cascade) so deleting an account removes personal data but keeps the audit trail anonymous.
CREATE TABLE accounts (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  display_name text NOT NULL,
  password_hash text NOT NULL,
  date_of_birth date NOT NULL,
  created_at timestamptz NOT NULL,
  failed_logins int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_daily_topup_day date,
  reminder_minutes int CHECK (reminder_minutes IS NULL OR reminder_minutes BETWEEN 15 AND 480),
  reminder_ack_at timestamptz
);
CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL, last_seen_at timestamptz NOT NULL
);
CREATE TABLE password_reset_tokens (
  token_hash text PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL, used_at timestamptz
);
CREATE TABLE play_intervals (
  id bigserial PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_hash text NOT NULL, started_at timestamptz NOT NULL, ended_at timestamptz NOT NULL
);
CREATE INDEX ON play_intervals (account_id, started_at);
