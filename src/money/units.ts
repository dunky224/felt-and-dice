/**
 * Currencies and integer minor units. Every money value in Vellum is a bigint
 * count of the smallest unit: sat (BTC), litoshi (LTC), piconero (XMR).
 */

export const CURRENCIES = ["BTC", "LTC", "XMR"] as const;
export type Currency = (typeof CURRENCIES)[number];

export const DECIMALS: Record<Currency, number> = { BTC: 8, LTC: 8, XMR: 12 };
export const MINOR_PER_MAJOR: Record<Currency, bigint> = { BTC: 100_000_000n, LTC: 100_000_000n, XMR: 1_000_000_000_000n };

export function isCurrency(x: unknown): x is Currency {
  return typeof x === "string" && (CURRENCIES as readonly string[]).includes(x);
}

export function assertCurrency(x: unknown): Currency {
  if (!isCurrency(x)) throw new RangeError(`unknown currency ${String(x)}`);
  return x;
}

/** A strictly positive amount of minor units. */
export function assertPositiveMinor(value: bigint, label = "amount"): bigint {
  if (typeof value !== "bigint") throw new TypeError(`${label} must be a bigint of minor units, got ${typeof value}`);
  if (value <= 0n) throw new RangeError(`${label} must be positive, got ${value}`);
  return value;
}

/**
 * Parse a decimal string in major units ("0.001") into minor units, exactly.
 * Rejects more decimals than the currency has, signs, exponents and anything
 * that isn't a plain decimal. Never goes through a float.
 */
export function parseMajor(text: string, currency: Currency): bigint {
  const m = /^(\d{1,15})(?:\.(\d+))?$/.exec(text.trim());
  if (!m) throw new RangeError(`not a plain decimal amount: ${JSON.stringify(text)}`);
  const whole = m[1] as string;
  const frac = m[2] ?? "";
  const d = DECIMALS[currency];
  if (frac.length > d) throw new RangeError(`${currency} has at most ${d} decimals, got ${frac.length}`);
  return BigInt(whole) * MINOR_PER_MAJOR[currency] + BigInt(frac.padEnd(d, "0") || "0");
}

/** Format minor units as a major-unit decimal string with trailing zeros trimmed (at least 2 decimals kept). */
export function formatMajor(minor: bigint, currency: Currency): string {
  const neg = minor < 0n;
  const abs = neg ? -minor : minor;
  const per = MINOR_PER_MAJOR[currency];
  const whole = abs / per;
  let frac = (abs % per).toString().padStart(DECIMALS[currency], "0").replace(/0+$/, "");
  if (frac.length < 2) frac = frac.padEnd(2, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

/** Convert a driver value (string/number/bigint from SQL `::text`) into bigint, refusing anything lossy. */
export function toMinor(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  throw new TypeError(`not an integer minor-unit value: ${String(value)}`);
}
