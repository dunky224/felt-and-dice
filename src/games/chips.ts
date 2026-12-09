/** Chip amounts are whole, non-negative safe integers. Chips have no cash value. */
export function assertChipAmount(value: number, label = "amount"): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive whole number of chips, got ${value}`);
  }
}
