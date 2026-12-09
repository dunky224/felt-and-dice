# Games spec

Originals only: dice, limbo, crash, plinko, mines. No aggregator, third-party slots, live dealer or sportsbook.

| Game | House edge | Notes |
|---|---|---|
| Dice | 1.0% | Roll 0.00–99.99. Multiplier = 0.99 / win chance. |
| Limbo | 1.0% | Target 1.01–1,000,000×. Outcome `X = max(1.00, floor(0.99 / (1 − f) × 100) / 100)`, f from the HMAC float. Win if X ≥ target, pays target. P(X ≥ m) = 0.99/m, so RTP is exactly 99% at every target (before payout rounding down). |
| Crash | 1.0% | Same curve as limbo: P(X ≥ m) = 0.99/m, so every cash-out target returns 99%. Instant bust (X = 1.00) on 1 − 0.99/1.01 ≈ 1.98% of rounds. The brief's ~3% isn't compatible with a 1% edge (see RISKS.md). Multiplayer rounds share one seed chain (published hash chain). |
| Plinko | 1.0% | 8–16 rows, low/medium/high risk. Payout tables computed so the binomial-weighted RTP is exactly 99% (rounded down). |
| Mines | 1.0–3.0% | 5×5 grid, 1–24 mines. Multiplier after k safe picks = (1 − edge) / P(k safe). Edge configurable per mine count within 1–3%. |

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
