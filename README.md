# Vellum

Provably fair crypto casino (BTC Lightning + on-chain, LTC, XMR) with five original games:
dice, limbo, crash, plinko and mines. It's built to operate under an Anjouan gaming licence.
Real-money mode won't start until a licence number is configured. Until then it runs on
testnet/regtest/stagenet.

Start with [`CLAUDE.md`](CLAUDE.md) for the architecture and invariants, then `docs/spec/`.
Decisions are logged in [`RISKS.md`](RISKS.md); out-of-scope work is in [`DEFERRED.md`](DEFERRED.md).

## Commands

```
npm install
npm test              # unit + PGlite-backed DB tests (no Postgres server needed)
TEST_DATABASE_URL=postgres://... npm test   # also against a real Postgres
npm run typecheck
npm run rtp           # 1M-round RTP simulations, regenerates docs/RTP.md
DATABASE_URL=postgres://... npm run db:migrate
```

Secrets (wallet seeds, macaroons, RPC passwords) are environment variables and never committed.
See `.env.example` for the variables that exist.
