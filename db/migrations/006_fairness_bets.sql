-- Provably fair seed pairs and settled bets.
-- The server seed is secret while the pair is active and revealed on rotation.

CREATE TABLE seed_pairs (
  id               bigserial PRIMARY KEY,
  player_ref       text NOT NULL,
  server_seed      text NOT NULL CHECK (server_seed ~ '^[0-9a-f]{64}$'),
  server_seed_hash text NOT NULL CHECK (server_seed_hash ~ '^[0-9a-f]{64}$'),
  client_seed      text NOT NULL CHECK (length(client_seed) BETWEEN 1 AND 64 AND position(':' in client_seed) = 0),
  next_nonce       bigint NOT NULL DEFAULT 0 CHECK (next_nonce >= 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  revealed_at      timestamptz
);
-- Exactly one active (unrevealed) pair per player.
CREATE UNIQUE INDEX seed_pairs_one_active ON seed_pairs (player_ref) WHERE revealed_at IS NULL;
CREATE INDEX seed_pairs_player_idx ON seed_pairs (player_ref, id DESC);

-- Only the nonce may advance and the reveal timestamp may be set, once. Seeds never change.
CREATE FUNCTION seed_pairs_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'seed pairs cannot be deleted'; END IF;
  IF NEW.server_seed <> OLD.server_seed OR NEW.server_seed_hash <> OLD.server_seed_hash
     OR NEW.client_seed <> OLD.client_seed OR NEW.player_ref <> OLD.player_ref THEN
    RAISE EXCEPTION 'seed pair % is immutable', OLD.id;
  END IF;
  IF NEW.next_nonce < OLD.next_nonce THEN RAISE EXCEPTION 'nonce cannot go backwards'; END IF;
  IF OLD.revealed_at IS NOT NULL AND (NEW.revealed_at IS DISTINCT FROM OLD.revealed_at OR NEW.next_nonce <> OLD.next_nonce) THEN
    RAISE EXCEPTION 'seed pair % is revealed and closed', OLD.id;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER seed_pairs_guard BEFORE UPDATE OR DELETE ON seed_pairs FOR EACH ROW EXECUTE FUNCTION seed_pairs_guard();

CREATE TABLE bets (
  id                 text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{20}$'),
  player_ref         text NOT NULL,
  client_request_id  text NOT NULL CHECK (length(client_request_id) BETWEEN 1 AND 64),
  game               text NOT NULL CHECK (game IN ('dice', 'limbo', 'crash', 'plinko', 'mines')),
  currency           text NOT NULL CHECK (currency IN ('BTC', 'LTC', 'XMR')),
  amount             bigint NOT NULL CHECK (amount > 0),
  payout             bigint NOT NULL CHECK (payout >= 0),
  multiplier_bps     bigint NOT NULL CHECK (multiplier_bps >= 0),
  params             jsonb NOT NULL,
  outcome            jsonb NOT NULL,
  seed_pair_id       bigint NOT NULL REFERENCES seed_pairs(id),
  nonce              bigint NOT NULL CHECK (nonce >= 0),
  bet_tx_id          bigint NOT NULL REFERENCES money_transactions(id),
  win_tx_id          bigint REFERENCES money_transactions(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (seed_pair_id, nonce),
  UNIQUE (player_ref, client_request_id),
  CHECK ((payout > 0) = (win_tx_id IS NOT NULL))
);
CREATE INDEX bets_player_idx ON bets (player_ref, created_at DESC);
CREATE INDEX bets_recent_idx ON bets (created_at DESC);

CREATE FUNCTION bets_forbid_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'settled bets are append-only';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER bets_immutable BEFORE UPDATE OR DELETE ON bets FOR EACH ROW EXECUTE FUNCTION bets_forbid_change();
