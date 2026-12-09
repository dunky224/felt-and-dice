/**
 * Fiat prices for display and for KYC threshold snapshots. Never used in ledger amounts.
 * CoinGecko free tier, sampled into `price_samples`.
 */
import type { Db } from "../db/index.js";
import { CURRENCIES, MINOR_PER_MAJOR, toMinor, type Currency } from "../money/units.js";

const COINGECKO_IDS: Record<Currency, string> = { BTC: "bitcoin", LTC: "litecoin", XMR: "monero" };
const LIVE_MS = 2 * 60_000;
const STALE_MS = 15 * 60_000;

export type UsdBasis = "live" | "stale" | "high_30d";

export interface UsdQuote {
  centsPerMajor: bigint;
  basis: UsdBasis;
}

/** Convert a JSON price (dollars, a float from the API) to integer cents. Display data only. */
export function dollarsToCents(dollars: unknown): bigint {
  if (typeof dollars !== "number" || !Number.isFinite(dollars) || dollars <= 0) throw new RangeError(`bad price ${String(dollars)}`);
  const [whole, frac = ""] = dollars.toFixed(2).split(".");
  return BigInt(whole!) * 100n + BigInt(frac.padEnd(2, "0"));
}

/** USD value of a deposit in cents, rounded UP (conservative for KYC thresholds). */
export function usdCentsFor(amount: bigint, currency: Currency, centsPerMajor: bigint): bigint {
  const per = MINOR_PER_MAJOR[currency];
  return (amount * centsPerMajor + per - 1n) / per;
}

/** Fetch current prices from CoinGecko and store them. Returns the cents-per-major map. */
export async function sampleCoinGecko(db: Db, fetchImpl: typeof fetch = fetch, baseUrl = "https://api.coingecko.com/api/v3"): Promise<Partial<Record<Currency, bigint>>> {
  const ids = CURRENCIES.map((c) => COINGECKO_IDS[c]).join(",");
  const res = await fetchImpl(`${baseUrl}/simple/price?ids=${ids}&vs_currencies=usd`, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
  const body = (await res.json()) as Record<string, { usd?: number }>;
  const out: Partial<Record<Currency, bigint>> = {};
  for (const c of CURRENCIES) {
    const usd = body[COINGECKO_IDS[c]]?.usd;
    if (usd === undefined) continue;
    const cents = dollarsToCents(usd);
    await db.query("INSERT INTO price_samples (currency, usd_cents_per_major) VALUES ($1, $2)", [c, cents.toString()]);
    out[c] = cents;
  }
  return out;
}

/**
 * Price for a KYC snapshot (RISKS.md): latest sample if under 2 min old ("live"), under
 * 15 min ("stale"), otherwise the 30-day high ("high_30d"). Null if we have never sampled.
 */
export async function quoteForSnapshot(db: Db, currency: Currency, now = new Date()): Promise<UsdQuote | null> {
  const latest = await db.query<{ c: string; at: Date | string }>(
    "SELECT usd_cents_per_major::text AS c, sampled_at AS at FROM price_samples WHERE currency = $1 ORDER BY sampled_at DESC LIMIT 1",
    [currency],
  );
  const row = latest.rows[0];
  if (row) {
    const age = now.getTime() - new Date(row.at).getTime();
    if (age <= LIVE_MS) return { centsPerMajor: toMinor(row.c), basis: "live" };
    if (age <= STALE_MS) return { centsPerMajor: toMinor(row.c), basis: "stale" };
  }
  const high = await db.query<{ c: string | null }>(
    "SELECT max(usd_cents_per_major)::text AS c FROM price_samples WHERE currency = $1 AND sampled_at > $2::timestamptz - interval '30 days'",
    [currency, now.toISOString()],
  );
  const c = high.rows[0]?.c;
  return c ? { centsPerMajor: toMinor(c), basis: "high_30d" } : null;
}
