-- Server-side state for rounds that span several requests (blackjack, crash).
-- `state` holds the secret parts (shoe, crash point) and is never sent to clients while a round is live.
CREATE TABLE IF NOT EXISTS game_rounds (
  id          uuid PRIMARY KEY,
  account_id  uuid NOT NULL,
  game        text NOT NULL CHECK (game IN ('blackjack', 'crash')),
  status      text NOT NULL CHECK (status IN ('live', 'settled')),
  state       jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  settled_at  timestamptz
);
-- At most one live round per player per game.
CREATE UNIQUE INDEX IF NOT EXISTS game_rounds_one_live ON game_rounds (account_id, game) WHERE status = 'live';
CREATE INDEX IF NOT EXISTS game_rounds_account_idx ON game_rounds (account_id, created_at DESC);
