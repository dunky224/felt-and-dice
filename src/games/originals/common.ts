/** Shared payout arithmetic for the originals. Integers only; payouts round down. */

export const BPS = 10_000n;

export class BetValidationError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = "BetValidationError";
  }
}

/** Payout in minor units for a stake at a multiplier in basis points (1x = 10_000). Rounds down. */
export function payoutFor(stake: bigint, multiplierBps: bigint): bigint {
  if (stake <= 0n) throw new BetValidationError("stake must be positive");
  if (multiplierBps < 0n) throw new BetValidationError("multiplier must be non-negative");
  return (stake * multiplierBps) / BPS;
}

export function intParam(v: unknown, name: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new BetValidationError(`${name} must be an integer from ${min} to ${max}`);
  }
  return v;
}
