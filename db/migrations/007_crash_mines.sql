-- Crash (shared rounds on a published hash chain) and mines (per-player, on the player's seed pair).
-- Live state is mutable; the settled result goes to the append-only bets table.

CREATE TABLE crash_chains (
  id             bigserial PRIMARY KEY,
  terminal_hash  text NOT NULL UNIQUE CHECK (terminal_hash ~ '^[0-9a-f]{64}$'),
  length         integer NOT NULL CHECK (length > 0),
  -- Public salt chosen after the terminal hash is published (a Bitcoin block hash), so the
  -- operator can't have picked a favourable chain.
  salt           text CHECK (salt IS NULL OR salt ~ '^[0-9a-f]{64}$'),
  salt_source    text,
  status         text NOT NULL DEFAULT 'committed' CHECK (status IN ('committed', 'active', 'exhausted')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  activated_at   timestamptz,
  CHECK (status = 'committed' OR salt IS NOT NULL)
);
CREATE UNIQUE INDEX crash_chains_one_active ON crash_chains ((true)) WHERE status = 'active';

CREATE TABLE crash_chain_seeds (
  chain_id  bigint NOT NULL REFERENCES crash_chains(id),
  idx       integer NOT NULL CHECK (idx >= 1),
  seed      text NOT NULL CHECK (seed ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (chain_id, idx)
);

CREATE TABLE crash_rounds (
  id               bigserial PRIMARY KEY,
  chain_id         bigint NOT NULL REFERENCES crash_chains(id),
  round_index      integer NOT NULL CHECK (round_index >= 1),
  status           text NOT NULL CHECK (status IN ('betting', 'running', 'crashed')),
  -- Engine clock in epoch milliseconds.
  betting_ends_ms  bigint NOT NULL,
  started_ms       bigint,
  crash_ms         bigint,
  crash_point      integer CHECK (crash_point IS NULL OR crash_point >= 100),
  crashed_ms       bigint,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chain_id, round_index),
  CHECK (status = 'betting' OR (started_ms IS NOT NULL AND crash_ms IS NOT NULL AND crash_point IS NOT NULL)),
  CHECK (status <> 'crashed' OR crashed_ms IS NOT NULL)
);
CREATE UNIQUE INDEX crash_rounds_one_open ON crash_rounds ((true)) WHERE status <> 'crashed';

CREATE TABLE crash_bets (
  id              text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{20}$'),
  round_id        bigint NOT NULL REFERENCES crash_rounds(id),
  player_ref      text NOT NULL,
  request_id      text NOT NULL,
  currency        text NOT NULL CHECK (currency IN ('BTC', 'LTC', 'XMR')),
  amount          bigint NOT NULL CHECK (amount > 0),
  requested_auto  integer CHECK (requested_auto IS NULL OR requested_auto >= 101),
  -- Effective auto cash-out: the player's target, lowered to the max-profit cap.
  auto_cashout    integer NOT NULL CHECK (auto_cashout >= 101),
  cashed_out_at   integer CHECK (cashed_out_at IS NULL OR cashed_out_at >= 101),
  status          text NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'won', 'lost')),
  bet_tx_id       bigint NOT NULL REFERENCES money_transactions(id),
  win_tx_id       bigint REFERENCES money_transactions(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (round_id, player_ref),
  UNIQUE (player_ref, request_id),
  CHECK ((status = 'won') = (win_tx_id IS NOT NULL AND cashed_out_at IS NOT NULL))
);
CREATE INDEX crash_bets_round_idx ON crash_bets (round_id, status);

CREATE TABLE mines_games (
  id            text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{20}$'),
  player_ref    text NOT NULL,
  request_id    text NOT NULL,
  currency      text NOT NULL CHECK (currency IN ('BTC', 'LTC', 'XMR')),
  amount        bigint NOT NULL CHECK (amount > 0),
  mines         integer NOT NULL CHECK (mines BETWEEN 1 AND 24),
  seed_pair_id  bigint NOT NULL REFERENCES seed_pairs(id),
  nonce         bigint NOT NULL CHECK (nonce >= 0),
  picks         jsonb NOT NULL DEFAULT '[]'::jsonb,
  status        text NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'cashed', 'busted')),
  bet_tx_id     bigint NOT NULL REFERENCES money_transactions(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (seed_pair_id, nonce),
  UNIQUE (player_ref, request_id)
);
CREATE UNIQUE INDEX mines_games_one_live ON mines_games (player_ref) WHERE status = 'live';

-- Settled bets now come from a player seed pair (dice, limbo, mines) or a crash round.
ALTER TABLE bets ALTER COLUMN seed_pair_id DROP NOT NULL;
ALTER TABLE bets ALTER COLUMN nonce DROP NOT NULL;
ALTER TABLE bets ADD COLUMN crash_round_id bigint REFERENCES crash_rounds(id);
ALTER TABLE bets ADD CONSTRAINT bets_source CHECK (
  (seed_pair_id IS NOT NULL AND nonce IS NOT NULL AND crash_round_id IS NULL)
  OR (seed_pair_id IS NULL AND nonce IS NULL AND crash_round_id IS NOT NULL));
CREATE INDEX bets_crash_round_idx ON bets (crash_round_id) WHERE crash_round_id IS NOT NULL;
