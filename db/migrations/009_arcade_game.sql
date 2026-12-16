-- Arcade games (wheels, slots, tile boards, target chases) settle as one chip-ledger game; the game id is in metadata.
-- Guarded: the money-layer tests apply migrations without the legacy chip tables (001-003).
DO $$
BEGIN
  IF to_regclass('public.ledger_transactions') IS NOT NULL THEN
    ALTER TABLE ledger_transactions DROP CONSTRAINT IF EXISTS ledger_transactions_game_check;
    ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_game_check CHECK (game IN ('blackjack', 'crash', 'dice', 'arcade'));
  END IF;
END $$;
