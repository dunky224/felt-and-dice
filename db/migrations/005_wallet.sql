-- Deposit addresses, Lightning invoices, deposits and price samples.
-- Deposits are the operational record; money only moves through money_transactions.

CREATE TABLE wallet_address_cursors (
  currency   text PRIMARY KEY CHECK (currency IN ('BTC', 'LTC', 'XMR')),
  next_index integer NOT NULL DEFAULT 0 CHECK (next_index >= 0)
);
INSERT INTO wallet_address_cursors (currency) VALUES ('BTC'), ('LTC'), ('XMR');

CREATE TABLE wallet_addresses (
  id               bigserial PRIMARY KEY,
  currency         text NOT NULL CHECK (currency IN ('BTC', 'LTC', 'XMR')),
  player_ref       text NOT NULL,
  address          text NOT NULL UNIQUE,
  -- BIP32 child index for BTC/LTC, subaddress minor index (account 0) for XMR.
  derivation_index integer NOT NULL CHECK (derivation_index >= 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (currency, derivation_index)
);
CREATE INDEX wallet_addresses_player_idx ON wallet_addresses (player_ref, currency, id DESC);

CREATE TABLE lightning_invoices (
  payment_hash    text PRIMARY KEY CHECK (payment_hash ~ '^[0-9a-f]{64}$'),
  player_ref      text NOT NULL,
  amount_sats     bigint NOT NULL CHECK (amount_sats > 0 AND amount_sats <= 1000000),
  payment_request text NOT NULL,
  expires_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  settled_at      timestamptz
);
CREATE INDEX lightning_invoices_open_idx ON lightning_invoices (expires_at) WHERE settled_at IS NULL;

CREATE TABLE deposits (
  id                     bigserial PRIMARY KEY,
  currency               text NOT NULL CHECK (currency IN ('BTC', 'LTC', 'XMR')),
  rail                   text NOT NULL CHECK (rail IN ('onchain', 'lightning', 'xmr')),
  -- Transaction hash (Lightning: payment hash) and output index (XMR: subaddress minor index, Lightning: 0).
  txid                   text NOT NULL,
  vout                   integer NOT NULL CHECK (vout >= 0),
  player_ref             text NOT NULL,
  address                text,
  amount                 bigint NOT NULL CHECK (amount > 0),
  confirmations          integer NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  required_confirmations integer NOT NULL CHECK (required_confirmations >= 0),
  status                 text NOT NULL DEFAULT 'seen' CHECK (status IN ('seen', 'credited', 'reversed')),
  usd_cents              bigint CHECK (usd_cents IS NULL OR usd_cents >= 0),
  usd_basis              text CHECK (usd_basis IN ('live', 'stale', 'high_30d')),
  ledger_tx_id           bigint REFERENCES money_transactions(id),
  reversal_tx_id         bigint REFERENCES money_transactions(id),
  first_seen_at          timestamptz NOT NULL DEFAULT now(),
  credited_at            timestamptz,
  reversed_at            timestamptz,
  UNIQUE (currency, txid, vout),
  CHECK ((status = 'seen') = (ledger_tx_id IS NULL)),
  CHECK ((status = 'reversed') = (reversal_tx_id IS NOT NULL))
);
CREATE INDEX deposits_player_idx ON deposits (player_ref, currency, credited_at);
CREATE INDEX deposits_open_idx ON deposits (currency) WHERE status = 'seen';

CREATE TABLE price_samples (
  id                  bigserial PRIMARY KEY,
  currency            text NOT NULL CHECK (currency IN ('BTC', 'LTC', 'XMR')),
  usd_cents_per_major bigint NOT NULL CHECK (usd_cents_per_major > 0),
  sampled_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX price_samples_idx ON price_samples (currency, sampled_at DESC);

-- Account holds (reorg reversal, AML flags). A hold blocks withdrawals until cleared.
CREATE TABLE account_holds (
  id          bigserial PRIMARY KEY,
  player_ref  text NOT NULL,
  reason      text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  cleared_at  timestamptz,
  cleared_by  text
);
CREATE INDEX account_holds_open_idx ON account_holds (player_ref) WHERE cleared_at IS NULL;
