# Deferred (week three and later)

Nothing here gets built in the first 14 days. Each line says what brings it back.

| Item | Pick up when |
|---|---|
| Affiliate dashboard | 10+ active referrers, or any referrer asks for stats we can't pull with a SQL query in under 10 minutes. |
| Bonus buy | Licence confirms it's allowed under the game rules, and plinko/mines have run 30 days with RTP inside tolerance in production. |
| Live chat (player to player) | DAU > 1,000, plus a moderator rota with at least 2 people. |
| Support chat widget | Support email gets more than 30 tickets a day. |
| Tournaments / races | 4 consecutive weeks of positive GGR, plus a rakeback cost model reviewed. |
| Native mobile app | PWA install rate > 15% of mobile sessions, or a store policy allows real-money crypto gambling in at least one target market. |
| Ledger balance snapshots | p95 balance query > 20 ms, or any account passes 100k entries. |
| Multi-sig cold storage | Cold holdings pass 5 BTC equivalent. |
| Second Lightning node / LSP | Lightning payment failure rate > 2% over 7 days, or inbound liquidity < 2× the daily deposit volume. |
| Extra currencies (ETH, SOL, stablecoins) | A licensor/banking partner requires it, or a player survey shows >25% demand. |
| Extra languages | > 20% of traffic from one non-English locale for 30 days. |
| Third-party game providers | Never during the originals-only phase. Revisit after 6 months of operation. |
| Block scanning / ZMQ deposit detection | Watch list > 5,000 addresses, or a watcher tick takes > 10 s. |
| Crash per-round liability cap | Sum of potential crash payouts in one round exceeds 10% of the house balance for that currency. |
| Crash state push (WebSocket/SSE) instead of polling | More than 200 concurrent crash viewers, or poll traffic > 20 req/s. |
| Back-office web UI for withdrawal review, holds and KYC (with 2FA and roles) | More than one operator, or more than 50 manual reviews a day. |
| Batched BTC payouts (many withdrawals in one transaction) | More than 200 on-chain BTC withdrawals a day, or network fees above 1% of withdrawn volume in a month. |
| Child-pays-for-parent / RBF bumping of stuck payouts | Any payout unconfirmed for more than 6 hours twice in one month. |
