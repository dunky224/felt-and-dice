-- Withdrawals and operational alerts.
-- Money moves only through money_transactions: reserve (player -> pending_withdrawal) on request,
-- then either send (pending -> external, fees) or release (pending -> player).

CREATE TABLE withdrawals (
  id              text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{20}$'),
  player_ref      text NOT NULL,
  request_id      text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 64),
  currency        text NOT NULL CHECK (currency IN ('BTC', 'LTC', 'XMR')),
  rail            text NOT NULL CHECK (rail IN ('onchain', 'lightning', 'xmr')),
  destination     text NOT NULL CHECK (length(destination) BETWEEN 1 AND 2000),
  -- amount is what leaves the player's balance; net_amount is what arrives; fee_charged is ours.
  amount          bigint NOT NULL CHECK (amount > 0),
  fee_charged     bigint NOT NULL CHECK (fee_charged >= 0),
  net_amount      bigint NOT NULL CHECK (net_amount > 0),
  usd_cents       bigint,
  status          text NOT NULL CHECK (status IN ('pending_review', 'approved', 'sending', 'sent', 'failed', 'rejected', 'cancelled', 'needs_reconcile')),
  auto_approved   boolean NOT NULL DEFAULT false,
  review_reasons  jsonb NOT NULL DEFAULT '[]'::jsonb,
  reviewed_by     text,
  txid            text,
  network_fee     bigint CHECK (network_fee IS NULL OR network_fee >= 0),
  failure         text,
  reserve_tx_id   bigint NOT NULL REFERENCES money_transactions(id),
  settle_tx_id    bigint REFERENCES money_transactions(id),
  release_tx_id   bigint REFERENCES money_transactions(id),
  attempts        integer NOT NULL DEFAULT 0,
  requested_at    timestamptz NOT NULL DEFAULT now(),
  approved_at     timestamptz,
  sending_at      timestamptz,
  sent_at         timestamptz,
  closed_at       timestamptz,
  UNIQUE (player_ref, request_id),
  CHECK (amount = fee_charged + net_amount),
  CHECK ((status = 'sent') = (settle_tx_id IS NOT NULL)),
  CHECK ((status IN ('failed', 'rejected', 'cancelled')) = (release_tx_id IS NOT NULL))
);
CREATE INDEX withdrawals_status_idx ON withdrawals (status, requested_at);
CREATE INDEX withdrawals_player_idx ON withdrawals (player_ref, requested_at DESC);
CREATE INDEX withdrawals_sent_idx ON withdrawals (currency, sent_at) WHERE status = 'sent';

CREATE TABLE ops_alerts (
  id           bigserial PRIMARY KEY,
  kind         text NOT NULL,
  -- Same key = same problem; only one open alert per key.
  dedupe_key   text NOT NULL,
  severity     text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  message      text NOT NULL,
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  notified_at  timestamptz,
  resolved_at  timestamptz
);
CREATE UNIQUE INDEX ops_alerts_one_open ON ops_alerts (dedupe_key) WHERE resolved_at IS NULL;

CREATE TABLE custody_transfers (
  id           bigserial PRIMARY KEY,
  currency     text NOT NULL CHECK (currency IN ('BTC', 'LTC', 'XMR')),
  direction    text NOT NULL CHECK (direction IN ('sweep_to_cold', 'refill_from_warm')),
  amount       bigint NOT NULL CHECK (amount > 0),
  destination  text NOT NULL,
  txid         text,
  network_fee  bigint,
  fee_tx_id    bigint REFERENCES money_transactions(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Address index on the cold xpub's internal chain (m/1/i) for sweeps, separate from deposit addresses (m/0/i).
CREATE TABLE cold_sweep_cursors (
  currency   text PRIMARY KEY CHECK (currency IN ('BTC', 'LTC')),
  next_index integer NOT NULL DEFAULT 0 CHECK (next_index >= 0)
);
INSERT INTO cold_sweep_cursors (currency) VALUES ('BTC'), ('LTC');

-- Verified KYC tier per player. Written by the KYC flows (day 10) and by operators; read by withdrawals.
-- No row means tier 0: every withdrawal goes to manual review.
CREATE TABLE player_kyc (
  player_ref  text PRIMARY KEY,
  tier        integer NOT NULL CHECK (tier BETWEEN 0 AND 3),
  verified_by text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
