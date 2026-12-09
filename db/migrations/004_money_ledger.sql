-- Vellum money ledger. Integer minor units (sat, litoshi, piconero), double entry, append-only.
-- There is no balance column: an account's balance is the balance_after of its newest entry,
-- which this trigger computes under a row lock on the account. Invariants live in the database
-- so no code path can skip them.

CREATE TABLE money_accounts (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('player', 'player_bonus', 'house', 'external', 'fees', 'pending_withdrawal', 'bonus_pool')),
  currency    text NOT NULL CHECK (currency IN ('BTC', 'LTC', 'XMR')),
  owner_ref   text,
  -- System accounts that every bet touches (house) are split into shards so bets don't all
  -- serialise on one row lock. Player accounts are always shard 0.
  shard       smallint NOT NULL DEFAULT 0 CHECK (shard >= 0 AND shard < 64),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind IN ('player', 'player_bonus')) = (owner_ref IS NOT NULL)),
  CHECK (kind IN ('player', 'player_bonus', 'house') OR shard = 0),
  CHECK (kind <> 'player' OR shard = 0),
  CHECK (kind <> 'player_bonus' OR shard = 0),
  UNIQUE NULLS NOT DISTINCT (kind, currency, owner_ref, shard)
);

INSERT INTO money_accounts (kind, currency, shard)
SELECT 'house', c, s FROM unnest(ARRAY['BTC', 'LTC', 'XMR']) AS c, generate_series(0, 15) AS s;
INSERT INTO money_accounts (kind, currency)
SELECT k, c FROM unnest(ARRAY['external', 'fees', 'pending_withdrawal', 'bonus_pool']) AS k, unnest(ARRAY['BTC', 'LTC', 'XMR']) AS c;

CREATE TABLE money_transactions (
  id               bigserial PRIMARY KEY,
  kind             text NOT NULL CHECK (kind IN (
                     'deposit', 'deposit_reversal', 'bet', 'win', 'bet_refund',
                     'withdrawal_reserve', 'withdrawal_send', 'withdrawal_release', 'withdrawal_fee', 'network_fee',
                     'bonus_grant', 'bonus_convert', 'bonus_forfeit', 'rakeback', 'referral',
                     'house_funding', 'cold_sweep', 'house_adjustment')),
  currency         text NOT NULL CHECK (currency IN ('BTC', 'LTC', 'XMR')),
  idempotency_key  text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  ref              text,
  metadata         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX money_transactions_ref_idx ON money_transactions (ref) WHERE ref IS NOT NULL;

CREATE TABLE money_entries (
  id              bigserial PRIMARY KEY,
  transaction_id  bigint NOT NULL REFERENCES money_transactions(id),
  account_id      bigint NOT NULL REFERENCES money_accounts(id),
  amount          bigint NOT NULL CHECK (amount <> 0),
  balance_after   bigint NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (transaction_id, account_id)
);
CREATE INDEX money_entries_account_idx ON money_entries (account_id, id DESC);

-- Lock the account, check currency, compute balance_after from the newest entry and refuse a
-- negative player balance. The id is taken from the sequence *after* the lock, so within one
-- account a higher id always means a later write.
CREATE FUNCTION money_entry_before_insert() RETURNS trigger AS $$
DECLARE
  acct_kind text;
  acct_currency text;
  tx_currency text;
  prev bigint;
BEGIN
  SELECT kind, currency INTO acct_kind, acct_currency FROM money_accounts WHERE id = NEW.account_id FOR UPDATE;
  IF acct_kind IS NULL THEN
    RAISE EXCEPTION 'unknown money account %', NEW.account_id;
  END IF;
  SELECT currency INTO tx_currency FROM money_transactions WHERE id = NEW.transaction_id;
  IF acct_currency <> tx_currency THEN
    RAISE EXCEPTION 'currency mismatch: account % holds %, transaction % is %', NEW.account_id, acct_currency, NEW.transaction_id, tx_currency;
  END IF;
  NEW.id := nextval(pg_get_serial_sequence('money_entries', 'id'));
  SELECT balance_after INTO prev FROM money_entries WHERE account_id = NEW.account_id ORDER BY id DESC LIMIT 1;
  NEW.balance_after := coalesce(prev, 0) + NEW.amount;
  NEW.created_at := now();
  IF acct_kind IN ('player', 'player_bonus') AND NEW.balance_after < 0 THEN
    RAISE EXCEPTION 'insufficient funds: account % has %, change %', NEW.account_id, coalesce(prev, 0), NEW.amount;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER money_entries_before_insert BEFORE INSERT ON money_entries
  FOR EACH ROW EXECUTE FUNCTION money_entry_before_insert();

-- At commit: every transaction has at least two entries and they sum to zero.
CREATE FUNCTION money_check_balanced() RETURNS trigger AS $$
DECLARE
  tx_id bigint;
  total numeric;
  n int;
BEGIN
  IF TG_TABLE_NAME = 'money_transactions' THEN
    tx_id := NEW.id;
  ELSE
    tx_id := NEW.transaction_id;
  END IF;
  SELECT coalesce(sum(amount), 0), count(*) INTO total, n FROM money_entries WHERE transaction_id = tx_id;
  IF n < 2 THEN
    RAISE EXCEPTION 'unbalanced: transaction % has % entries, needs at least 2', tx_id, n;
  END IF;
  IF total <> 0 THEN
    RAISE EXCEPTION 'unbalanced: transaction % sums to %', tx_id, total;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER money_transactions_balanced AFTER INSERT ON money_transactions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION money_check_balanced();
CREATE CONSTRAINT TRIGGER money_entries_balanced AFTER INSERT ON money_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION money_check_balanced();

CREATE FUNCTION money_forbid_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'money ledger rows are append-only (% on %)', TG_OP, TG_TABLE_NAME;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER money_entries_immutable BEFORE UPDATE OR DELETE ON money_entries
  FOR EACH ROW EXECUTE FUNCTION money_forbid_change();
CREATE TRIGGER money_transactions_immutable BEFORE UPDATE OR DELETE ON money_transactions
  FOR EACH ROW EXECUTE FUNCTION money_forbid_change();
CREATE TRIGGER money_accounts_immutable BEFORE UPDATE OR DELETE ON money_accounts
  FOR EACH ROW EXECUTE FUNCTION money_forbid_change();
CREATE TRIGGER money_entries_no_truncate BEFORE TRUNCATE ON money_entries
  FOR EACH STATEMENT EXECUTE FUNCTION money_forbid_change();
CREATE TRIGGER money_transactions_no_truncate BEFORE TRUNCATE ON money_transactions
  FOR EACH STATEMENT EXECUTE FUNCTION money_forbid_change();
CREATE TRIGGER money_accounts_no_truncate BEFORE TRUNCATE ON money_accounts
  FOR EACH STATEMENT EXECUTE FUNCTION money_forbid_change();
