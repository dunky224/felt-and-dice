# Games spec

Originals only: dice, limbo, crash, plinko, mines. No aggregator, third-party slots, live dealer or sportsbook.

| Game | House edge | Notes |
|---|---|---|
| Dice | 1.0% | Roll 0.00–99.99. Multiplier = 0.99 / win chance. |
| Limbo | 1.0% | Target 1.01–1,000,000×. Outcome `X = max(1.00, floor(0.99 / (1 − f) × 100) / 100)`, f from the HMAC float. Win if X ≥ target, pays target. P(X ≥ m) = 0.99/m, so RTP is exactly 99% at every target (before payout rounding down). |
| Crash | 1.0% | Same curve as limbo: P(X ≥ m) = 0.99/m, so every cash-out target returns 99%. Instant bust (X = 1.00) on 1 − 0.99/1.01 ≈ 1.98% of rounds. The brief's ~3% isn't compatible with a 1% edge (see RISKS.md). Multiplayer rounds share one seed chain (published hash chain). |
| Plinko | 1.0% | 8–16 rows, low/medium/high risk. One uniformInt(2) per row; slot = number of rights. Tables from ⌊s·g^\|2k−n\|⌋/100 (g = 1.18/1.42/1.78) plus a fill pass, RTP ≤ 99% and within 2/2ⁿ of it. Committed as integers in `plinko-tables.ts` (regenerate with `scripts/gen-plinko-tables.ts`; a change is breaking). |
| Mines | 1.0–3.0% | 5×5 grid, 1–24 mines = first m of a Fisher–Yates shuffle of 0–24. Multiplier after k safe picks = ⌊(1 − edge) × C(25,k)/C(25−m,k)⌋. Edge: 1–4 mines 1%, 5–12 2%, 13–24 3%. One live game per player; seed rotation blocked while live. |

Blended house edge target: 1.2% (driven by the mines mix).

## RTP contract

- Exact RTP from closed form where one exists (all five do).
- 1M-round simulation per game and per representative setting, in `npm run rtp` and in tests.
- Tolerance: simulated RTP within 4σ of exact, where σ = payout std-dev / √N.
- Payouts in integer minor units, rounded down.

## Integrity

- No near-miss fakery. The outcome comes from the HMAC; visuals never change it.
- Loss stop positions (plinko path, mines reveal order on bust) come from the visual sub-stream.
- Server is the authority: clients send intents, the server draws and settles in one DB transaction.
- Max profit per bet is a stopping rule, never a payout haircut: crash auto-cashes at the cap
  multiplier, mines refuses a reveal that could pass the cap. RTP is unchanged.

## Crash engine

Phases: betting 6 s → running (multiplier ⌊100·e^(0.00006·t)⌋/100) → crashed → 3 s cooldown.
Every operation locks the open round and advances the state machine to "now" before acting, so a late
tick can't let a cash-out through after the crash, and several server instances can run the loop.
One bet per player per round. Manual cash-outs below 1.01× are refused.

## Neon Arcade (play-money chip games)

Fifty instant games for the free-to-play chip engine, in `src/games/arcade/`. All names and art are original.
Four mechanics: prize wheels (12), three-reel slots (14), pick-a-tile boards (14), target chases (10).

- Every game is a finite table. Multipliers are scaled from a relative shape to the game's RTP target (95–98%) and
  rounded **down** in basis points, so exact RTP never exceeds the target. `GET /api/arcade/games` publishes each table.
- Target chases win when `roll < floor(1,000,000 × rtp ÷ target)`, so RTP is at most the target for every target (1.02x–100x).
- The server draws every outcome and settles on the chip ledger (`game = 'arcade'`, game id in metadata). Tile boards
  shuffle the whole board server-side, so the pick cannot change the odds.
- Tests: exact RTP bounds for all 50, simulated vs exact RTP, deterministic replay, and API settlement against Postgres.
- Motion: glow pulses are 4s or slower, wins animate once, nothing strobes. `prefers-reduced-motion` removes all animation and delays.
