# Money spec

## Units

| Currency | Minor unit | Per major | Ledger code |
|---|---|---|---|
| BTC (Lightning + on-chain) | sat | 100,000,000 | `BTC` |
| LTC | litoshi | 100,000,000 | `LTC` |
| XMR | piconero | 1,000,000,000,000 | `XMR` |

Lightning and on-chain BTC share one `BTC` balance. All amounts are `bigint`. No floats.

## Ledger

- Tables: `ledger_accounts`, `ledger_transactions`, `ledger_entries`. No balance table.
- Accounts are `(kind, currency, owner)`. Kinds: `player`, `house` (bankroll and game P&L),
  `external` (money outside the system: chain/Lightning), `fees` (network fees we pay and fees we charge),
  `pending_withdrawal` (funds reserved while a withdrawal is in flight), `bonus` (bonus pool).
- Each transaction: one currency, ≥2 entries, sum zero (deferred constraint trigger), unique idempotency key.
- Balance = sum of entries. Writes lock the account row (`SELECT … FOR UPDATE`), read the sum, check
  non-negative for players, insert entries with `balance_after`.
- Append-only: UPDATE/DELETE/TRUNCATE rejected by triggers.
- Audit: every transaction sums to zero; every `balance_after` equals the running sum; no player negative;
  every currency sums to zero across all accounts.

## Transaction kinds

`deposit`, `deposit_reversal`, `bet`, `win`, `bet_refund`, `withdrawal_reserve`, `withdrawal_send`,
`withdrawal_release`, `withdrawal_fee`, `network_fee`, `bonus_grant`, `bonus_forfeit`, `rakeback`,
`referral`, `house_adjustment`.

## Rails

- **Lightning:** managed node via LND REST. Instant credit on invoice SETTLED, no confirmations.
  Invoices capped at 1M sats. Withdrawals above 1M sats are forced on-chain.
- **BTC on-chain:** HD addresses from the account xpub (BIP84, `m/0/i`). 1 conf < 1M sats, 2 ≤ 0.1 BTC, 3 above.
- **LTC:** HD addresses from xpub (BIP84 Litecoin, `ltc1…`). 1 conf under 0.5 LTC, 3 above.
  Flat withdrawal fee 0.001 LTC.
- **XMR:** one subaddress per user (account 0, index = user sequence). 1 conf under 0.5 XMR, 3 for 0.5–5,
  10 above 5 XMR. Flat withdrawal fee 0.0005 XMR. Behind `rails.xmr.enabled`.
- Idempotent crediting: `deposits` table unique on `(currency, txid, vout)`; Lightning uses
  `(BTC, payment_hash, 0)`. The ledger idempotency key is `deposit:<currency>:<txid>:<vout>`.
- No USDT, no fiat, no on-ramp, no processor.

## Deposit lifecycle

`seen` → `confirming` (n of required) → `credited`. A reorg that removes a credited tx →
`reversed` (reversing ledger transaction + withdrawal freeze + review). Each state change is idempotent.

## Withdrawals

Code: `src/wallet/withdrawals.ts` (service), `payout.ts` (node adapters), `custody.ts` (hot float),
`scripts/withdrawal-worker.ts` (sender), `scripts/withdrawals-admin.ts` (operator tool).

1. Request → validate address/invoice offline (`withdrawal-address.ts`) and on the node, rail, minimum,
   hold → `withdrawal_reserve` (player → pending_withdrawal). Idempotent on (player, requestId).
   Geofence/VPN checks are added at this step on day 10.
2. Review rules (RISKS.md) give a list of reasons; empty → `approved` at once, else `pending_review`.
   Manual review is always required above 5M sats equivalent, or 5M sats of auto-approved volume in 24 h.
3. Worker claims one `approved` row (row lock, SKIP LOCKED), commits it as `sending`, then calls the node.
   - success → `withdrawal_send` (pending −amount, external +net, fees +our fee) and `network_fee`
     (fees −paid, external +paid) → `sent`
   - node refused, final (bad address, expired invoice) → `withdrawal_release` → `failed`
   - node refused, temporary (hot wallet short) → back to `approved`, critical alert, rail paused this pass
   - outcome unknown (timeout, crash) → stays `sending`; never re-sent
4. Reconcile (every 60 s): `sending` older than 2 min and `needs_reconcile` rows are looked up on the node
   (Core: wallet comment = withdrawal id; LND: payment hash; XMR: exactly one outgoing tx with the same
   destinations). Found → settle; failed → release; not found → `needs_reconcile` + critical alert, and an
   operator resolves it (`resolve-sent` / `resolve-not-sent`).
5. Player cancel and operator reject release the funds; both only before `sending`.

| Rail | Player fee | Min arriving | Notes |
|---|---|---|---|
| BTC on-chain | node's 2-block conservative rate × 141 vB, quoted at request | 50,000 sats | |
| BTC Lightning | 0 (we pay routing, limit 0.5%, min 10 sats) | 1,000 sats | invoice sets the amount; ≤ 1M sats; ≥ 10 min to expiry |
| LTC | 0.001 LTC | 0.01 LTC | |
| XMR | 0.0005 XMR | 0.01 XMR | |

- Median request-to-broadcast of auto-approved withdrawals under 60 s; checked hourly, alert above it.
- Custody: deposits land on cold xpub addresses (watch-only). Withdrawals pay from hot wallets (Core
  wallet, LND, monero-wallet-rpc spend wallet). Float cap = max(floor, 2 × p95 hourly volume, 7 days);
  floor 0.05 BTC / 5 LTC / 2 XMR. Above cap: sweep to 75% of cap, to a fresh address on the cold xpub's
  internal chain (m/1/i); XMR to the configured cold address. Below 50%: refill to 75% from the warm
  wallet if configured, else alert for a manual refill from cold. XMR also refills every 2 h when below
  75%, split into 8 outputs. One custody move per currency per 30 min; an unknown-outcome move blocks the
  currency until resolved. Only network fees of custody moves touch the ledger.
- Alerts: `ops_alerts`, one open per key; the worker posts new ones to `ALERT_WEBHOOK_URL`.

## Price feed

CoinGecko free tier, polled every 60 s, cached. Display and KYC-threshold snapshots only.
