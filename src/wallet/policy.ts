/**
 * Rail rules from docs/spec/money.md and RISKS.md, as pure functions.
 */
import { MINOR_PER_MAJOR, type Currency } from "../money/units.js";

export type Rail = "onchain" | "lightning" | "xmr";

/** Lightning invoices and Lightning withdrawals are capped here; above it, go on-chain. */
export const LIGHTNING_MAX_SATS = 1_000_000n;

const LTC_HALF = MINOR_PER_MAJOR.LTC / 2n; // 0.5 LTC
const XMR_HALF = MINOR_PER_MAJOR.XMR / 2n; // 0.5 XMR
const XMR_FIVE = MINOR_PER_MAJOR.XMR * 5n; // 5 XMR
const BTC_TENTH = MINOR_PER_MAJOR.BTC / 10n; // 0.1 BTC

/** Flat withdrawal fees charged to the player, in minor units. */
export const WITHDRAWAL_FEE: Record<Currency, bigint> = {
  BTC: 0n, // BTC on-chain is quoted live (fee rate × 141 vB, see withdrawals.ts); Lightning is free to the player.
  LTC: 100_000n, // 0.001 LTC
  XMR: 500_000_000n, // 0.0005 XMR
};

/** Confirmations needed before a deposit is credited. Lightning settles instantly. */
export function requiredConfirmations(currency: Currency, rail: Rail, amount: bigint): number {
  if (amount <= 0n) throw new RangeError("amount must be positive");
  if (rail === "lightning") {
    if (currency !== "BTC") throw new Error("Lightning is BTC only");
    return 0;
  }
  switch (currency) {
    case "BTC":
      if (rail !== "onchain") throw new Error(`BTC rail ${rail} not supported`);
      if (amount < LIGHTNING_MAX_SATS) return 1;
      return amount <= BTC_TENTH ? 2 : 3;
    case "LTC":
      if (rail !== "onchain") throw new Error(`LTC rail ${rail} not supported`);
      return amount < LTC_HALF ? 1 : 3;
    case "XMR":
      if (rail !== "xmr") throw new Error(`XMR rail ${rail} not supported`);
      if (amount < XMR_HALF) return 1;
      return amount <= XMR_FIVE ? 3 : 10;
  }
}

/** Which rail a BTC withdrawal must use. */
export function btcWithdrawalRail(amountSats: bigint): "lightning" | "onchain" {
  return amountSats > LIGHTNING_MAX_SATS ? "onchain" : "lightning";
}
