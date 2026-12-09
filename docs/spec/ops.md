# Ops spec

## Licence gate

- Licensing target: Anjouan. `config.licence = { issuer, number, url }`.
- `MODE=real` refuses to boot with an empty licence number. `MODE=test` uses testnet/regtest/stagenet
  and a fake-money banner.

## Geofence

Blocked: GB, US (+ territories), FR, NL, ES, AU, KM, KP, IR, MM, CU, SY, and the Crimea, Donetsk and
Luhansk regions. Config list. Checked at sign-up, deposit and withdrawal using GeoIP plus the KYC country;
the stricter wins. Datacenter/VPN IPs are blocked from deposit and withdrawal.

## KYC / AML

| Tier | Trigger | Collected |
|---|---|---|
| 1 | Before the first deposit | Name, DOB (18+), country, address; sanctions + PEP screen |
| 2 | 2,000 USD cumulative deposits, or a withdrawal that would pass it | ID document + liveness; manual queue |
| 3 | 10,000 USD cumulative, or a single withdrawal > 5M sats equivalent | Source of funds; manual queue |

AML rules: rapid deposit→withdraw with < 1× wagering, deposits from many addresses into one account,
one deposit address cluster feeding many accounts. Hits flag the account and route withdrawals to manual review.

## Responsible gambling (day one)

Deposit limits (daily/weekly/monthly; decreases are immediate, increases take effect after 24 h),
60-minute session reminder, reality check showing time played and net position, timeout (24h/7d/30d),
self-exclusion (6 months / 1 year / 5 years / permanent).

## Fraud

Device fingerprint on bonus claims; deposit-address and subaddress clustering; 30× wagering before bonus
funds can be withdrawn; manual review above 5M sats.

## Build order

| Day | Work |
|---|---|
| 1–2 | Schema, ledger, wallet, deposit watcher, idempotency |
| 3–4 | Dice, limbo, fairness core, verifier |
| 5–6 | Crash, mines |
| 7 | Plinko; RTP simulation to 1M rounds per game |
| 8 | Withdrawals, hot wallet, fee logic |
| 9 | Frontend, brand, shell |
| 10 | Terms, geofence, KYC tiers, protection tools |
| 11 | VIP/rakeback, referral links |
| 12 | Load test, RTP assertions, security pass |
| 13 | Soft-launch hardening |
| 14 | Public launch prep (licence number must be set) |

## Acceptance

RTP within tolerance on all five games; ledger invariant tests green; idempotency and replay tests green;
withdrawal edge cases green.
