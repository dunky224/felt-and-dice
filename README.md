# Felt & Dice

A free-to-play casino game. **Virtual chips only**: no cash-out, no purchase to keep playing, no conversion to money, no route to real-money gambling.

The repo holds the server-side engine (Phase 1), accounts (Phase 2 start), a small HTTP API and the web app.

## Play it on Windows (no installs, no Docker)

Open PowerShell (Start menu, type "PowerShell") and paste:

```
irm https://raw.githubusercontent.com/dunky224/felt-and-dice/feat/accounts-ui-wiring/scripts/windows/play.ps1 | iex
```

It downloads Node.js and the game into `C:\FeltAndDice`, sets up a private database inside that folder, starts the game and opens your browser. Afterwards use the "Felt and Dice" desktop shortcut. To get the latest version later, run `$env:FD_UPDATE=1` before the line above.

On any computer that already has Node 22 and a clone of this repo: `npm install && npm run build:web && npm run play` (embedded PostgreSQL, data in `./local-data`).

## Run it with your own PostgreSQL

```
npm install && npm run build:web
createdb felt_and_dice
export DATABASE_URL=postgres://localhost/felt_and_dice
npm run db:migrate
npm start                      # http://localhost:3000 (serves web/dist and /api)
```

For UI work run `npm start` in one terminal and `npm --prefix web run dev` in another (Vite proxies `/api`).
Password-reset links are printed to the server log until a real mail provider is plugged in (`src/server/main.ts`).

| Piece | Where |
|---|---|
| Server RNG, seeded commit-reveal stream | `src/rng/` |
| Dice, crash, blackjack as pure logic | `src/games/` |
| Chip ledger (PostgreSQL, double entry, append-only) | `src/ledger/`, `db/migrations/` |
| Accounts: sign-up with 18+ gate, login, reset, top-up, play time, delete, export | `src/accounts/` |
| Authoritative game rounds over HTTP | `src/server/` |
| Web app (Vite + React) | `web/` |
| Stake and payout glue for one round | `src/rounds.ts` |
| RTP simulation and published figures | `src/sim.ts`, `scripts/rtp-report.ts`, [`docs/RTP.md`](docs/RTP.md) |

## Commands

```
npm test                      # RNG, game, RTP and accounts tests (database tests skip without a database)
TEST_DATABASE_URL=postgres://... npm test   # also runs the ledger, accounts and API tests
E2E_DATABASE_URL=postgres://... npm run e2e  # browser tests; set CHROME_PATH to use an installed Chrome. Recreates the schema in that database!
DATABASE_URL=postgres://... npm run db:migrate
npm run rtp                   # regenerates docs/RTP.md
npm run typecheck
```

## Design notes

- **Randomness.** Games only see a `RandomSource`. `SeededRandom` derives its stream from HMAC-SHA256(serverSeed, `clientSeed:nonce:counter`). The server publishes `sha256(serverSeed)` before play and reveals the seed afterwards, so players can re-verify rounds. Integers are drawn with rejection sampling, so there is no modulo bias.
- **Integers only.** Chips are whole numbers. Multipliers are basis points or hundredths. Payout rounding always goes down, so it never favours the player by accident.
- **Blackjack.** Round state is plain data, and `publicView()` is the only thing a client may receive (no shoe, no hole card). Blackjack pays 3:2 rounded down, so odd stakes lose half a chip on a natural. The UI should steer players to even stakes.
- **Ledger.** Each transaction moves chips between two accounts and sums to zero. New chips only come from the `mint` account (sign-up grant, fixed daily top-up). `audit()` re-derives every balance from the entries. There is deliberately no transaction kind for cash-out, purchase or conversion.
- **Server is the authority.** Clients send intents (bet, hit, cash out). The server draws every random number, keeps the shoe and crash point secret while a round is live, and settles the ledger in one database transaction. Rounds currently use `CryptoRandom`; the commit-reveal `SeededRandom` is built and tested but not yet wired into per-player seeds.
- **No compulsion mechanics.** Nothing here adjusts odds or rewards based on a player's balance, losses or time played. RTP is the same for everyone.

## Return to player

See [`docs/RTP.md`](docs/RTP.md). In short: dice 99% (exact), crash 99% at every cash-out target, blackjack about 99.5% with basic strategy.
