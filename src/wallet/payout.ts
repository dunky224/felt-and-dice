/**
 * Hot wallets and payout rails.
 *
 * Deposits land on cold, watch-only xpub addresses. Withdrawals are paid from separate hot wallets:
 * Bitcoin Core / Litecoin Core (wallet RPC), LND (Lightning) and a monero-wallet-rpc spend wallet.
 *
 * Every send carries the withdrawal id as a reference so an interrupted send can be looked up
 * afterwards. Errors are split three ways, and the withdrawal worker relies on the split:
 *   SendRejectedError(retryable=false)  the node refused; nothing was sent (bad address, expired invoice)
 *   SendRejectedError(retryable=true)   the node refused for now (hot wallet short, wallet locked)
 *   anything else                       unknown: the send may or may not have happened; never retried blindly
 */
import { randomBytes } from "node:crypto";
import { DECIMALS, formatMajor, MINOR_PER_MAJOR, type Currency } from "../money/units.js";
import { digestAuthorization, parseDigestChallenge } from "./monero.js";

export class SendRejectedError extends Error {
  constructor(public readonly retryable: boolean, message: string) {
    super(message);
    this.name = "SendRejectedError";
  }
}

export interface Output {
  address: string;
  amount: bigint;
}

export interface SendResult {
  txid: string;
  /** Network fee we paid, in minor units. */
  networkFee: bigint;
}

export type RailLookup =
  | { state: "sent"; txid: string; networkFee: bigint }
  | { state: "failed" }
  | { state: "pending" }
  | { state: "not_found" };

export interface LookupHint {
  outputs: Output[];
  since: Date;
}

/** A wallet that holds spendable coins: used for withdrawals, sweeps and refills. */
export interface HotWallet {
  readonly currency: Currency;
  /** Confirmed (BTC/LTC) or unlocked (XMR) balance we can spend now. */
  spendableBalance(): Promise<bigint>;
  /** An address of this wallet, for refills. */
  receiveAddress(): Promise<string>;
  send(outputs: Output[], ref: string): Promise<SendResult>;
  lookup(ref: string, hint: LookupHint): Promise<RailLookup>;
}

export interface WithdrawalPayment {
  id: string;
  destination: string;
  /** Amount that must arrive. */
  amount: bigint;
  sendingAt: Date;
}

/** Pays one withdrawal on one rail. */
export interface WithdrawalRail {
  pay(w: WithdrawalPayment): Promise<SendResult>;
  lookup(w: WithdrawalPayment): Promise<RailLookup>;
}

export function hotWalletRail(wallet: HotWallet): WithdrawalRail {
  return {
    pay: (w) => wallet.send([{ address: w.destination, amount: w.amount }], w.id),
    lookup: (w) => wallet.lookup(w.id, { outputs: [{ address: w.destination, amount: w.amount }], since: w.sendingAt }),
  };
}

/**
 * Coin amount from a node's JSON number (BTC/LTC have 8 decimals) to minor units, without float math
 * on the result: JSON doubles round-trip 8-decimal values exactly through toFixed(8) far above 21M coins.
 */
export function coinNumberToMinor(value: unknown, currency: "BTC" | "LTC"): bigint {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) >= 1e8) throw new RangeError(`bad coin amount ${String(value)}`);
  const neg = value < 0;
  const [whole, frac] = Math.abs(value).toFixed(DECIMALS[currency]).split(".");
  const minor = BigInt(whole!) * MINOR_PER_MAJOR[currency] + BigInt(frac!);
  return neg ? -minor : minor;
}

// ---------------------------------------------------------------- Bitcoin Core / Litecoin Core

/** Core RPC error codes that mean the request itself is wrong; retrying cannot help. */
const CORE_PERMANENT = new Set([-3, -5, -8]); // type error, invalid address, invalid parameter

export class CoreRpcError extends Error {
  constructor(public readonly code: number, message: string) {
    super(message);
    this.name = "CoreRpcError";
  }
}

export class CoreRpc {
  constructor(
    /** Including the wallet path, e.g. http://127.0.0.1:8332/wallet/hot */
    private readonly url: string,
    private readonly auth: { user: string; pass: string },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async call<T>(method: string, params: Record<string, unknown> | unknown[] = []): Promise<T> {
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`${this.auth.user}:${this.auth.pass}`).toString("base64")}`,
      },
      body: JSON.stringify({ jsonrpc: "1.0", id: randomBytes(4).toString("hex"), method, params }),
    });
    // Core returns HTTP 500 with a JSON error body for RPC errors; anything without one is a transport problem.
    let json: { result?: T; error?: { code: number; message: string } | null } | undefined;
    try {
      json = (await res.json()) as typeof json;
    } catch {
      throw new Error(`core ${method} HTTP ${res.status} without a JSON body`);
    }
    if (json?.error) throw new CoreRpcError(json.error.code, `core ${method}: ${json.error.message}`);
    if (!res.ok) throw new Error(`core ${method} HTTP ${res.status}`);
    return json!.result as T;
  }
}

interface CoreTx {
  txid: string;
  category: string;
  comment?: string;
  fee?: number;
  amount: number;
  address?: string;
  abandoned?: boolean;
  confirmations: number;
}

export class CoreHotWallet implements HotWallet {
  constructor(
    public readonly currency: "BTC" | "LTC",
    private readonly rpc: CoreRpc,
    /** Confirmation target for sends and fee quotes. */
    private readonly confTarget = 2,
  ) {}

  async spendableBalance(): Promise<bigint> {
    const r = await this.rpc.call<{ mine: { trusted: number } }>("getbalances");
    return coinNumberToMinor(r.mine.trusted, this.currency);
  }

  async receiveAddress(): Promise<string> {
    return this.rpc.call<string>("getnewaddress", { label: "refill", address_type: "bech32" });
  }

  /** Fee rate the node expects for confirmation within `confTarget` blocks, in sat/vB (rounded up, ≥ 1). */
  async feeRateSatPerVb(): Promise<bigint> {
    const r = await this.rpc.call<{ feerate?: number; errors?: string[] }>("estimatesmartfee", { conf_target: this.confTarget, estimate_mode: "conservative" });
    if (r.feerate === undefined) throw new Error(`fee estimate unavailable: ${(r.errors ?? []).join("; ")}`);
    const perKvb = coinNumberToMinor(r.feerate, this.currency);
    const perVb = (perKvb + 999n) / 1000n;
    return perVb < 1n ? 1n : perVb;
  }

  async send(outputs: Output[], ref: string): Promise<SendResult> {
    if (outputs.length === 0) throw new SendRejectedError(false, "no outputs");
    const amounts: Record<string, string> = {};
    for (const o of outputs) {
      if (o.amount <= 0n) throw new SendRejectedError(false, "output amount must be positive");
      if (amounts[o.address]) throw new SendRejectedError(false, "duplicate output address");
      amounts[o.address] = formatMajor(o.amount, this.currency); // Core accepts amounts as decimal strings
    }
    let txid: string;
    try {
      txid = await this.rpc.call<string>("sendmany", {
        dummy: "", amounts, minconf: 1, comment: ref, replaceable: true, conf_target: this.confTarget, estimate_mode: "conservative",
      });
    } catch (e) {
      if (e instanceof CoreRpcError) throw new SendRejectedError(!CORE_PERMANENT.has(e.code), e.message);
      throw e; // transport failure: unknown outcome
    }
    return { txid, networkFee: await this.feeOf(txid) };
  }

  private async feeOf(txid: string): Promise<bigint> {
    const tx = await this.rpc.call<{ fee?: number }>("gettransaction", { txid });
    return tx.fee === undefined ? 0n : -coinNumberToMinor(tx.fee, this.currency);
  }

  async lookup(ref: string, hint: LookupHint): Promise<RailLookup> {
    const txs = await this.rpc.call<CoreTx[]>("listtransactions", { label: "*", count: 1000, skip: 0, include_watchonly: false });
    // Every send by this wallet carries its reference as the comment. The newest 1000 wallet entries
    // cover any send still inside the reconcile window (hint.since) at our volumes.
    void hint;
    const mine = txs.filter((t) => t.category === "send" && t.comment === ref);
    if (mine.length === 0) return { state: "not_found" };
    const tx = mine[0]!;
    if (tx.abandoned) return { state: "failed" };
    return { state: "sent", txid: tx.txid, networkFee: await this.feeOf(tx.txid) };
  }
}

// ---------------------------------------------------------------- Lightning (LND REST)

export interface DecodedInvoice {
  amountSats: bigint;
  paymentHash: string;
  expiresAt: Date;
}

/** Routing fee limit we pay: 0.5% of the amount, at least 10 sats. The player is not charged for it. */
export function lightningFeeLimit(amountSats: bigint): bigint {
  const pct = (amountSats * 5n + 999n) / 1000n;
  return pct < 10n ? 10n : pct;
}

/** LND's answers for "we never tried to pay this hash". */
const UNKNOWN_PAYMENT = /isn't initiated|not initiated|payment not found|unknown payment/i;

export class LndPayout implements WithdrawalRail {
  constructor(
    private readonly baseUrl: string,
    /** An admin-scoped macaroon on the hot node (pay + read), from the environment. */
    private readonly macaroonHex: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!/^[0-9a-f]+$/i.test(macaroonHex)) throw new Error("LND macaroon must be hex");
  }

  private url(path: string): string {
    return `${this.baseUrl.replace(/\/$/, "")}${path}`;
  }

  private headers(): Record<string, string> {
    return { "Grpc-Metadata-macaroon": this.macaroonHex, "content-type": "application/json" };
  }

  async decode(invoice: string): Promise<DecodedInvoice> {
    const res = await this.fetchImpl(this.url(`/v1/payreq/${encodeURIComponent(invoice)}`), { headers: this.headers() });
    if (!res.ok) throw new SendRejectedError(false, `invoice could not be decoded (HTTP ${res.status})`);
    const b = (await res.json()) as { num_satoshis?: string; num_msat?: string; payment_hash: string; timestamp: string; expiry: string };
    const msat = BigInt(b.num_msat ?? "0");
    if (msat % 1000n !== 0n) throw new SendRejectedError(false, "invoice amount must be whole sats");
    return {
      amountSats: msat / 1000n,
      paymentHash: b.payment_hash,
      expiresAt: new Date((Number(b.timestamp) + Number(b.expiry || "3600")) * 1000),
    };
  }

  async pay(w: WithdrawalPayment): Promise<SendResult> {
    const res = await this.fetchImpl(this.url("/v1/channels/transactions"), {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ payment_request: w.destination, fee_limit: { fixed: lightningFeeLimit(w.amount).toString() } }),
    });
    if (!res.ok) throw new Error(`LND pay HTTP ${res.status}`); // outcome unknown
    const b = (await res.json()) as { payment_error?: string; payment_hash?: string; payment_route?: { total_fees?: string } };
    if (b.payment_error) {
      const e = b.payment_error;
      // Already paid / in flight: the payment may have gone out. Leave it to reconciliation.
      if (/already paid|in transition|in flight/i.test(e)) throw new Error(`LND: ${e}`);
      throw new SendRejectedError(/insufficient|local balance|temporary/i.test(e), `LND: ${e}`);
    }
    return { txid: Buffer.from(b.payment_hash ?? "", "base64").toString("hex"), networkFee: BigInt(b.payment_route?.total_fees ?? "0") };
  }

  async lookup(w: WithdrawalPayment): Promise<RailLookup> {
    const hash = (await this.decode(w.destination)).paymentHash;
    const res = await this.fetchImpl(this.url(`/v2/router/track/${Buffer.from(hash, "hex").toString("base64url")}?no_inflight_updates=true`), {
      headers: this.headers(),
    });
    const text = await res.text();
    if (UNKNOWN_PAYMENT.test(text)) return { state: "not_found" };
    if (!res.ok) throw new Error(`LND track HTTP ${res.status}`);
    const first = text.split("\n").find((l) => l.trim());
    const p = (JSON.parse(first ?? "{}") as { result?: { status?: string; fee_sat?: string; payment_hash?: string }; error?: { message?: string } });
    if (p.error) return UNKNOWN_PAYMENT.test(p.error.message ?? "") ? { state: "not_found" } : { state: "pending" };
    switch (p.result?.status) {
      case "SUCCEEDED": return { state: "sent", txid: hash, networkFee: BigInt(p.result.fee_sat ?? "0") };
      case "FAILED": return { state: "failed" };
      default: return { state: "pending" };
    }
  }
}

// ---------------------------------------------------------------- Monero (monero-wallet-rpc spend wallet)

function piconeroToNumber(v: bigint): number {
  if (v <= 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) throw new SendRejectedError(false, `XMR amount ${v} needs a manual send`);
  return Number(v);
}

function numberToPiconero(v: unknown): bigint {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  throw new RangeError(`unsafe XMR amount ${String(v)}`);
}

interface XmrOut {
  txid: string;
  fee: number;
  timestamp: number;
  destinations?: { address: string; amount: number }[];
}

export class MoneroHotWallet implements HotWallet {
  readonly currency = "XMR" as const;

  constructor(
    private readonly url: string,
    private readonly auth: { user: string; pass: string } | undefined,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** JSON-RPC call keeping the error code, so a refusal can be told apart from a transport failure. */
  private async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const target = `${this.url.replace(/\/$/, "")}/json_rpc`;
    const body = JSON.stringify({ jsonrpc: "2.0", id: "0", method, params });
    const send = (authorization?: string) =>
      this.fetchImpl(target, { method: "POST", headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) }, body });
    let res = await send();
    if (res.status === 401 && this.auth) {
      const challenge = parseDigestChallenge(res.headers.get("www-authenticate") ?? "");
      res = await send(digestAuthorization(challenge, this.auth.user, this.auth.pass, "POST", new URL(target).pathname, randomBytes(8).toString("hex")));
    }
    if (!res.ok) throw new Error(`monero-wallet-rpc ${method} HTTP ${res.status}`);
    const json = (await res.json()) as { result?: T; error?: { code: number; message: string } };
    if (json.error) throw new CoreRpcError(json.error.code, `monero-wallet-rpc ${method}: ${json.error.message}`);
    return json.result as T;
  }

  async spendableBalance(): Promise<bigint> {
    const r = await this.call<{ unlocked_balance: number }>("get_balance", { account_index: 0 });
    return numberToPiconero(r.unlocked_balance);
  }

  async receiveAddress(): Promise<string> {
    return (await this.call<{ address: string }>("get_address", { account_index: 0 })).address;
  }

  /** Full check (checksum, network) by the wallet. */
  async validateAddress(address: string): Promise<boolean> {
    const r = await this.call<{ valid: boolean; subaddress?: boolean; nettype?: string }>("validate_address", { address, any_net_type: false });
    return r.valid === true;
  }

  async send(outputs: Output[], ref: string): Promise<SendResult> {
    void ref; // wallet-rpc has no comment field; lookup matches destinations instead
    const destinations = outputs.map((o) => ({ address: o.address, amount: piconeroToNumber(o.amount) }));
    let r: { tx_hash: string; fee: number };
    try {
      r = await this.call("transfer", { destinations, account_index: 0, priority: 0, get_tx_key: true });
    } catch (e) {
      if (e instanceof CoreRpcError) {
        const permanent = /address|invalid|destination/i.test(e.message) && !/unlocked|not enough|money/i.test(e.message);
        throw new SendRejectedError(!permanent, e.message);
      }
      throw e;
    }
    return { txid: r.tx_hash, networkFee: numberToPiconero(r.fee) };
  }

  async lookup(ref: string, hint: LookupHint): Promise<RailLookup> {
    void ref;
    const since = Math.floor(hint.since.getTime() / 1000) - 120;
    const r = await this.call<{ out?: XmrOut[]; pending?: XmrOut[]; failed?: XmrOut[] }>("get_transfers", { out: true, pending: true, failed: true, account_index: 0 });
    const want = hint.outputs.map((o) => `${o.address}:${o.amount}`).sort().join(",");
    const match = (list: XmrOut[] | undefined) =>
      (list ?? []).filter((t) => t.timestamp >= since && (t.destinations ?? []).map((d) => `${d.address}:${numberToPiconero(d.amount)}`).sort().join(",") === want);
    const sent = [...match(r.out), ...match(r.pending)];
    // Exactly one match is the only safe auto-resolution; anything else goes to a human.
    if (sent.length === 1) return { state: "sent", txid: sent[0]!.txid, networkFee: numberToPiconero(sent[0]!.fee) };
    if (sent.length > 1) return { state: "pending" };
    if (match(r.failed).length > 0) return { state: "failed" };
    return { state: "not_found" };
  }
}
