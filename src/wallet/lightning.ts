/**
 * Lightning deposits through a managed LND node's REST API (Voltage-hosted LND speaks it).
 * Credit on SETTLED only. Invoices are capped at 1M sats; larger deposits go on-chain.
 * The macaroon is an invoice-scoped macaroon from the environment, never from the repo.
 */
import type { Database } from "../db/index.js";
import type { DepositObservation } from "./deposits.js";
import { LIGHTNING_MAX_SATS } from "./policy.js";

export const INVOICE_EXPIRY_SECONDS = 900;

export interface LndInvoice {
  paymentHash: string;
  paymentRequest: string;
}

export interface LndLookup {
  state: "OPEN" | "SETTLED" | "CANCELED" | "ACCEPTED";
  amountPaidSats: bigint;
}

export class LndRestClient {
  constructor(
    private readonly baseUrl: string,
    private readonly macaroonHex: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!/^[0-9a-f]+$/i.test(macaroonHex)) throw new Error("LND macaroon must be hex");
  }

  private headers(): Record<string, string> {
    return { "Grpc-Metadata-macaroon": this.macaroonHex, "content-type": "application/json" };
  }

  async addInvoice(amountSats: bigint, memo: string): Promise<LndInvoice> {
    const res = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, "")}/v1/invoices`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ value: amountSats.toString(), memo, expiry: String(INVOICE_EXPIRY_SECONDS) }),
    });
    if (!res.ok) throw new Error(`LND addinvoice HTTP ${res.status}`);
    const body = (await res.json()) as { r_hash: string; payment_request: string };
    return { paymentHash: Buffer.from(body.r_hash, "base64").toString("hex"), paymentRequest: body.payment_request };
  }

  async lookupInvoice(paymentHashHex: string): Promise<LndLookup> {
    const hash = Buffer.from(paymentHashHex, "hex").toString("base64url");
    const res = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, "")}/v2/invoices/lookup?payment_hash=${hash}`, { headers: this.headers() });
    if (!res.ok) throw new Error(`LND lookup HTTP ${res.status}`);
    const body = (await res.json()) as { state: LndLookup["state"]; amt_paid_sat?: string };
    return { state: body.state, amountPaidSats: BigInt(body.amt_paid_sat ?? "0") };
  }
}

export class LightningDeposits {
  constructor(private readonly db: Database, private readonly lnd: LndRestClient, private readonly clock: () => Date = () => new Date()) {}

  /** Create a deposit invoice for a player. */
  async createInvoice(playerRef: string, amountSats: bigint): Promise<{ paymentRequest: string; paymentHash: string; expiresAt: Date }> {
    if (amountSats <= 0n) throw new RangeError("amount must be positive");
    if (amountSats > LIGHTNING_MAX_SATS) throw new RangeError(`Lightning deposits are capped at ${LIGHTNING_MAX_SATS} sats; use an on-chain address`);
    const inv = await this.lnd.addInvoice(amountSats, "Vellum deposit");
    const expiresAt = new Date(this.clock().getTime() + INVOICE_EXPIRY_SECONDS * 1000);
    await this.db.query(
      `INSERT INTO lightning_invoices (payment_hash, player_ref, amount_sats, payment_request, expires_at) VALUES ($1, $2, $3, $4, $5)`,
      [inv.paymentHash, playerRef, amountSats.toString(), inv.paymentRequest, expiresAt.toISOString()],
    );
    return { ...inv, expiresAt };
  }

  /** Poll open invoices (plus one hour of grace after expiry) and report settled ones. */
  async scan(): Promise<DepositObservation[]> {
    const open = await this.db.query<{ payment_hash: string; player_ref: string }>(
      `SELECT payment_hash, player_ref FROM lightning_invoices
       WHERE settled_at IS NULL AND expires_at > $1::timestamptz - interval '1 hour'`,
      [this.clock().toISOString()],
    );
    const out: DepositObservation[] = [];
    for (const inv of open.rows) {
      const r = await this.lnd.lookupInvoice(inv.payment_hash);
      if (r.state !== "SETTLED" || r.amountPaidSats <= 0n) continue;
      out.push({
        currency: "BTC",
        rail: "lightning",
        txid: inv.payment_hash,
        vout: 0,
        playerRef: inv.player_ref,
        amount: r.amountPaidSats,
        confirmations: 0,
        inChain: true,
      });
    }
    return out;
  }

  /** Mark invoices settled once their deposit is credited, so they leave the poll set. */
  async markSettled(paymentHash: string): Promise<void> {
    await this.db.query("UPDATE lightning_invoices SET settled_at = $2 WHERE payment_hash = $1 AND settled_at IS NULL", [
      paymentHash,
      this.clock().toISOString(),
    ]);
  }
}
