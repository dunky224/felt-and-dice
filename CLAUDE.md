# Vellum — working notes for Claude

Vellum is a crypto casino (BTC Lightning + on-chain, LTC, XMR) built to be operated under an
**Anjouan gaming licence**. It grew out of the Felt & Dice free-to-play engine in this repo.
Real-money operation is locked behind a licence number in config (see "Licence gate").

Read these before changing anything:

| File | What it holds |
|---|---|
| `RISKS.md` | Every grey decision, with the reason. Add a row when you decide something. |
| `DEFERRED.md` | Out-of-scope work and the condition that brings each item back. |
| `docs/spec/money.md` | Rails, ledger, deposits, withdrawals, hot/cold wallet. |
| `docs/spec/fairness.md` | Commit-reveal, HMAC derivation, verifier, published math. |
| `docs/spec/games.md` | Dice, limbo, crash, plinko, mines; house edge; RTP contract. |
| `docs/spec/ui.md` | Brand, components, motion, accessibility. |
| `docs/spec/seo.md` | Static marketing routes, tools, schema, performance budget. |
| `docs/spec/ops.md` | Licence gate, KYC/AML, protection, fraud, geofence, build order. |

If something you learn contradicts these files, fix the file in the same commit.

## Architecture

```
src/
  money/        units, currencies, double-entry ledger (no game imports)
  wallet/       HD derivation, deposits (watcher), withdrawals, payout rails, hot-wallet custody
  fairness/     seeds, commit-reveal, HMAC float stream, verifier (pure, no DB, no money)
  games/        pure game math: input + RandomSource -> outcome + multiplier
  bets/         bet service: seed pairs, nonce, settle instant games on the ledger
  verify/       replay a public bet record (pure; bundled into the browser verifier)
  sim/          RTP simulations on the real HMAC stream
  compliance/   licence gate, geofence, KYC tiers, AML rules, responsible-gambling limits
  ops/          operational alerts (deduplicated, delivered to a webhook)
  server/       HTTP API: the only place that composes money + fairness + games
web/            client app (not indexable)
site/           statically generated marketing + tool pages (indexable)
db/migrations/  ordered SQL, applied by scripts/migrate.ts
```

Dependency direction is one way: `server -> bets -> {money, games, fairness}`; `verify -> {games, fairness}`.
New games live in `src/games/originals/` (the old `src/games/*.ts` are Felt & Dice chip games).
`games` may import `fairness` (RandomSource only). `money` imports nothing from games or fairness.
`fairness` and `games` must test standalone with no database.

The DB layer is a small `Db` interface (`query`, `transaction`). Production uses `pg`; tests use
PGlite (in-process Postgres) so they run without a server. CI also runs them against Postgres 16.

## Transition from Felt & Dice

`src/ledger`, `src/rounds.ts`, the blackjack code and migrations 001–003 are the old free-to-play chip
engine. They still back the existing web app until the server is rewired onto `src/money` (days 3–4
for games, day 9 for the frontend). Don't extend them; delete each piece once its replacement lands.

## Money-flow invariants (tests enforce every one)

1. **Integer minor units only.** sats (BTC), litoshi (LTC), piconero (XMR). `bigint` in SQL and in
   TypeScript. No `number` holds money, no floats anywhere on the money path. Multipliers are integer
   basis points (1x = 10_000); payouts round **down**.
2. **Double entry.** Every ledger transaction has ≥2 entries, all in one currency, summing to zero.
   A database trigger rejects any transaction whose entries do not sum to zero at commit.
3. **Balance is derived.** There is no mutable balance column. Balance = `SUM(entries.amount)` for the
   account. `balance_after` on each entry is written once under lock and never updated.
4. **Append-only.** Triggers reject UPDATE/DELETE/TRUNCATE on ledger tables. Corrections are new
   reversing transactions.
5. **Idempotent.** Every transaction carries a unique `idempotency_key`. On-chain credits are also
   unique on `(currency, txid, vout)`. Replaying any input produces no new rows.
6. **No negative player balance.** Checked under a row lock on the account before insert.
7. **Per-currency conservation.** For each currency, the sum over all accounts is zero. External money
   enters through `external:<currency>` system accounts, so `-external` equals customer + house funds.
8. **Fiat is display only.** CoinGecko prices are never written into ledger amounts. KYC thresholds that
   need a fiat value snapshot the rate on the deposit row, separately from the ledger.

## RTP contract

House edge: dice 1.0%, limbo 1.0%, crash 1.0%, plinko 1.0%, mines 1.0–3.0% (config per board).
Blended target 1.2%. Each game ships with: exact RTP where a closed form exists, a 1M-round
simulation, and a test asserting simulated RTP is within tolerance (|sim − exact| < 4σ of the
per-round payout standard deviation over 1M rounds, and never above 1 − edge + tolerance).
No near-miss fakery: any visual stop positions on a loss come from a sub-seed of the same HMAC.

## Licence gate

`config.licence.number` empty → `REAL_MONEY` mode refuses to start. Testnet/regtest/stagenet modes run
without it. Terms and footer render the licence number and issuer from config; there is no
"pending" wording anywhere.

## Git policy

- Remote is `origin` (github.com/dunky224/felt-and-dice). Solo project: push straight to `main`.
- Commit after each completed unit. Conventional commits: `feat:`, `fix:`, `chore:`, `test:`, `docs:`.
- Run `npm test` (and `npm run typecheck`) before every commit.
- `git pull --rebase` before every push. Never force-push `main`. Never amend a pushed commit.
- Branch only for changes to the money layer (`src/money`, `src/wallet`, money migrations) or the
  fairness module (`src/fairness`). Merge back to `main` once green, then push.
- Never commit secrets. xpubs are public and go in `config/`. Seeds, mnemonics, macaroons, wallet-rpc
  passwords and keystore passwords never enter the repo. New env vars go in `.env.example` with dummy values.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Commands

```
npm test              # unit + PGlite-backed DB tests
npm run typecheck
npm run rtp           # 1M-round simulations of all five games (~3 min), regenerates docs/RTP.md
npm run db:migrate    # DATABASE_URL=postgres://...
npx tsx scripts/withdrawal-worker.ts     # sends withdrawals, reconciles, manages hot float, delivers alerts
npx tsx scripts/withdrawals-admin.ts     # operator: review queue, approve/reject, resolve unknown sends, KYC tier
```
