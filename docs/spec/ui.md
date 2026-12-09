# UI spec

## Brand

- Dark only. Base `#0A0A0B`. Warm-neutral greys. Warm off-white parchment accent (`#EDE6D6`).
  One muted amber for wins (`#C9A24A`). No other accent colours.
- Elevation through 1px borders at 6–8% white, not shadows. Radius 8–12px, used consistently.
- Inter for UI; a tighter display cut for numbers; `font-variant-numeric: tabular-nums` everywhere.
- Contrast ≥ 4.5:1. Visible focus rings. Honour `prefers-reduced-motion`.

## Layout

- Mobile-first (90% of traffic is phones).
- Sticky header: BalancePill + coin switcher.
- Lobby: three-across game grid.
- Bet panel in the bottom third, thumb-reachable: stake presets, ½, 2×, max, one large primary button.
- Footer: live payout ticker streaming real withdrawals (amount, coin, time; no usernames).

## Motion

120–180ms ease-out, no bounce. Balance counts up. Win = soft glow + count-up.
Full-screen takeover only above 100×. Reduced motion: no count-up, instant state change.

## Components (build first)

Button, Input (with sats/minor-unit suffix), BalancePill, GameCard, BetControls, HistoryStrip,
Toast, Modal, VerifyPanel.

## Required screens

Lobby, each game, wallet (deposit/withdraw per rail), KYC flow, responsible-gambling settings
(limits, reminder, reality check, self-exclusion), bet history with verify links, licence/terms footer.
