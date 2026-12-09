# Felt & Dice: core engine (Phase 1)

A free-to-play casino game. **Virtual chips only**: no cash-out, no purchase to keep playing, no conversion to money, no route to real-money gambling.

This package is the server-side engine. It has no UI and no HTTP layer.

| Piece | Where |
|---|---|
| Server RNG, seeded commit-reveal stream | `src/rng/` |
| Dice, crash, blackjack as pure logic | `src/games/` |
| Chip ledger (PostgreSQL, double entry, append-only) | `src/ledger/`, `db/migrations/` |
| Stake and payout glue for one round | `src/rounds.ts` |
| RTP simulation and published figures | `src/sim.ts`, `scripts/rtp-report.ts`, [`docs/RTP.md`](docs/RTP.md) |

## Commands

```
npm test                      # RNG, game and RTP tests (ledger tests skip without a database)
TEST_DATABASE_URL=postgres://... npm test   # also runs the ledger tests
DATABASE_URL=postgres://... npm run db:migrate
npm run rtp                   # regenerates docs/RTP.md
npm run typecheck
```

## Design notes

- **Randomness.** Games only see a `RandomSource`. `SeededRandom` derives its stream from HMAC-SHA256(serverSeed, `clientSeed:nonce:counter`). The server publishes `sha256(serverSeed)` before play and reveals the seed afterwards, so players can re-verify rounds. Integers are drawn with rejection sampling, so there is no modulo bias.
- **Integers only.** Chips are whole numbers. Multipliers are basis points or hundredths. Payout rounding always goes down, so it never favours the player by accident.
- **Blackjack.** Round state is plain data, and `publicView()` is the only thing a client may receive (no shoe, no hole card). Blackjack pays 3:2 rounded down, so odd stakes lose half a chip on a natural. The UI should steer players to even stakes.
- **Ledger.** Each transaction moves chips between two accounts and sums to zero. New chips only come from the `mint` account (sign-up grant, fixed daily top-up). `audit()` re-derives every balance from the entries. There is deliberately no transaction kind for cash-out, purchase or conversion.
- **No compulsion mechanics.** Nothing here adjusts odds or rewards based on a player's balance, losses or time played. RTP is the same for everyone.

## Return to player

See [`docs/RTP.md`](docs/RTP.md). In short: dice 99% (exact), crash 99% at every cash-out target, blackjack about 99.5% with basic strategy.
