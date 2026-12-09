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

1. Request → validate address, rail, limits, KYC tier, geofence, bonus wagering → `withdrawal_reserve`
   (player → pending_withdrawal).
2. Auto-approve if the rules in RISKS.md pass, else manual queue. Manual review is always required above
   5M sats equivalent.
3. Send from the hot wallet. On broadcast/settle: `withdrawal_send` (pending → external), plus the fee.
4. On failure or rejection: `withdrawal_release` (pending → player).
- Median request-to-broadcast under 60 s is a hard requirement; measured and alerted.
- Hot float capped per currency; excess swept to cold; refill alerts below 50% of cap.
  XMR hot wallet refilled every 2 h into 8 outputs (20-minute unlock).

## Price feed

CoinGecko free tier, polled every 60 s, cached. Display and KYC-threshold snapshots only.
