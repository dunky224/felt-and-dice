-- Virtual chip ledger. Chips are a game token with no monetary value:
-- there is deliberately no entry kind for cash-out, purchase-to-continue or conversion.
CREATE TABLE IF NOT EXISTS ledger_accounts (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('player', 'system')),
  -- System accounts: 'mint' (source of granted chips) and 'table' (stakes in play / returns).
  name        text UNIQUE,
  owner_ref   text UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'system' AND name IS NOT NULL AND owner_ref IS NULL)
      OR (kind = 'player' AND owner_ref IS NOT NULL AND name IS NULL))
);
INSERT INTO ledger_accounts (kind, name) VALUES ('system', 'mint'), ('system', 'table')
  ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS ledger_transactions (
  id               bigserial PRIMARY KEY,
  kind             text NOT NULL CHECK (kind IN ('signup_grant', 'daily_topup', 'stake', 'payout', 'refund')),
  game             text CHECK (game IN ('blackjack', 'crash', 'dice')),
  round_ref        text,
  idempotency_key  text NOT NULL UNIQUE,
  metadata         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- One row per account movement. Each transaction's amounts sum to zero (double entry).
CREATE TABLE IF NOT EXISTS ledger_entries (
  id             bigserial PRIMARY KEY,
  transaction_id bigint NOT NULL REFERENCES ledger_transactions(id),
  account_id     bigint NOT NULL REFERENCES ledger_accounts(id),
  amount         bigint NOT NULL CHECK (amount <> 0),
  balance_after  bigint NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ledger_entries_account_idx ON ledger_entries (account_id, id);
CREATE INDEX IF NOT EXISTS ledger_entries_tx_idx ON ledger_entries (transaction_id);

-- Cached balance, only ever changed by post_ledger_transaction().
CREATE TABLE IF NOT EXISTS ledger_balances (
  account_id bigint PRIMARY KEY REFERENCES ledger_accounts(id),
  balance    bigint NOT NULL DEFAULT 0
);

-- Player balances may never go negative; system accounts may.
-- The ledger is append-only.
CREATE OR REPLACE FUNCTION ledger_forbid_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger rows are append-only';
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ledger_entries_immutable ON ledger_entries;
CREATE TRIGGER ledger_entries_immutable BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
DROP TRIGGER IF EXISTS ledger_transactions_immutable ON ledger_transactions;
CREATE TRIGGER ledger_transactions_immutable BEFORE UPDATE OR DELETE ON ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
DROP TRIGGER IF EXISTS ledger_entries_no_truncate ON ledger_entries;
CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_forbid_change();
