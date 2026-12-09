# Fairness spec

Mandatory on every game. No bet resolves without a committed seed pair.

## Seeds

- Server seed: 32 random bytes, hex. `sha256(serverSeed)` is shown to the player before any bet on it.
- Client seed: chosen by the player (1–64 printable chars); defaults to 16 random hex chars, editable.
- Nonce: starts at 0, +1 per bet on that seed pair, stored with the bet.
- Rotation: the player can rotate at any time. Rotation reveals the old server seed and commits a new one.
  An active seed is never revealed.

## Derivation

`HMAC-SHA256(key = serverSeed, msg = "${clientSeed}:${nonce}:${cursor}")`, cursor = 0, 1, 2…
The key is the ASCII text of the 64-char hex seed (what players copy), not its decoded bytes.
Client seeds may not contain `:` (the field separator). Integers come from `uniformInt` (rejection sampling).
Each 32-byte block yields 8 uint32 values. Floats use 4 bytes each:
`f = b0/256 + b1/256² + b2/256³ + b3/256⁴` in [0,1). Game-specific draws are documented per game.
Visual-only randomness (loss stop positions, animation jitter) comes from a sub-stream
`msg = "${clientSeed}:${nonce}:visual:${cursor}"`, so the whole presented sequence verifies too.

## Crash chain

`seed[i−1] = SHA256(seed[i])` (hex text); `seed[0]` (terminal hash) is published before round 1.
Round r uses seed[r]; its crash point is the limbo curve on `HMAC-SHA256(seed[r], "${salt}:0:0")`.
Salt = hash of a Bitcoin block whose height is announced together with the terminal hash, so it is
unknown when the chain is committed. `scripts/crash-chain.ts create|activate`. The verifier hashes the
revealed round seed r times and compares with the terminal hash.

## Verifier

- Implemented: `src/verify` (pure), `GET /api/v1/bets/{id}` (public), page `/verify` and `/verify/{betId}` (web/verify.html),
  plus a by-seeds mode that needs no bet record.
- Public page `/provably-fair` plus `/verify/{betId}`: anyone can fetch a settled bet by ID
  (game, params, client seed, nonce, server-seed hash, revealed seed once rotated) and replay it in the browser.
- The verifier runs the same `src/fairness` + `src/games` modules, bundled for the browser.
- Published math per game: crash curve, plinko path and payout tables, mines shuffle, dice/limbo mapping.

## Isolation

`src/fairness` has no imports from money, DB or UI. It must pass its tests on its own.
