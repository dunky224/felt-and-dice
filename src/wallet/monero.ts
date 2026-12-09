/**
 * XMR deposits through monero-wallet-rpc (view-only or full hot wallet), with HTTP digest auth.
 * One subaddress per player in account 0. Behind `rails.xmr.enabled` (see RISKS.md).
 */
import { createHash, randomBytes } from "node:crypto";
import type { Database } from "../db/index.js";
import type { DepositObservation } from "./deposits.js";
import type { SubaddressCreator } from "./addresses.js";

interface RpcTransfer {
  txid: string;
  amount: number | string;
  confirmations?: number;
  subaddr_index: { major: number; minor: number };
  address: string;
  unlock_time?: number;
  double_spend_seen?: boolean;
}

const md5 = (s: string) => createHash("md5").update(s).digest("hex");

/** Parse a WWW-Authenticate: Digest header. */
export function parseDigestChallenge(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of header.replace(/^Digest\s+/i, "").matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) {
    out[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? "";
  }
  return out;
}

export function digestAuthorization(
  challenge: Record<string, string>, user: string, pass: string, method: string, uri: string, cnonce: string, nc = "00000001",
): string {
  const realm = challenge.realm ?? "";
  const nonce = challenge.nonce ?? "";
  const ha1 = md5(`${user}:${realm}:${pass}`);
  const ha2 = md5(`${method}:${uri}`);
  const qop = challenge.qop?.split(",").map((s) => s.trim()).includes("auth") ? "auth" : undefined;
  const response = qop ? md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${nonce}:${ha2}`);
  const parts = [`username="${user}"`, `realm="${realm}"`, `nonce="${nonce}"`, `uri="${uri}"`, `response="${response}"`];
  if (challenge.algorithm) parts.push(`algorithm=${challenge.algorithm}`);
  if (challenge.opaque) parts.push(`opaque="${challenge.opaque}"`);
  if (qop) parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  return `Digest ${parts.join(", ")}`;
}

export class MoneroWalletRpc implements SubaddressCreator {
  constructor(
    private readonly url: string,
    private readonly auth?: { user: string; pass: string },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const target = `${this.url.replace(/\/$/, "")}/json_rpc`;
    const body = JSON.stringify({ jsonrpc: "2.0", id: "0", method, params });
    const send = (authorization?: string) =>
      this.fetchImpl(target, {
        method: "POST",
        headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
        body,
      });
    let res = await send();
    if (res.status === 401 && this.auth) {
      const challenge = parseDigestChallenge(res.headers.get("www-authenticate") ?? "");
      const uri = new URL(target).pathname;
      res = await send(digestAuthorization(challenge, this.auth.user, this.auth.pass, "POST", uri, randomBytes(8).toString("hex")));
    }
    if (!res.ok) throw new Error(`monero-wallet-rpc ${method} HTTP ${res.status}`);
    const json = (await res.json()) as { result?: T; error?: { message: string } };
    if (json.error) throw new Error(`monero-wallet-rpc ${method}: ${json.error.message}`);
    return json.result as T;
  }

  async createSubaddress(label: string): Promise<{ address: string; index: number }> {
    const r = await this.call<{ address: string; address_index: number }>("create_address", { account_index: 0, label });
    return { address: r.address, index: r.address_index };
  }

  async incoming(minHeight: number): Promise<RpcTransfer[]> {
    const r = await this.call<{ in?: RpcTransfer[]; pool?: RpcTransfer[] }>("get_transfers", {
      in: true, pool: true, account_index: 0, filter_by_height: minHeight > 0, min_height: minHeight,
    });
    return [...(r.in ?? []), ...(r.pool ?? []).map((t) => ({ ...t, confirmations: 0 }))];
  }

  /** Null if the wallet no longer knows the txid (dropped). */
  async transferByTxid(txid: string): Promise<RpcTransfer[] | null> {
    try {
      const r = await this.call<{ transfers?: RpcTransfer[]; transfer?: RpcTransfer }>("get_transfer_by_txid", { txid, account_index: 0 });
      return r.transfers ?? (r.transfer ? [r.transfer] : []);
    } catch (e) {
      if (e instanceof Error && /not found|Transaction not found/i.test(e.message)) return null;
      throw e;
    }
  }
}

function atomic(v: number | string): bigint {
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  // Amounts above 2^53 piconero (~9007 XMR) lose precision in JSON numbers; refuse rather than guess.
  throw new RangeError(`unsafe XMR amount ${String(v)}: needs manual credit`);
}

export class MoneroDepositSource {
  constructor(
    private readonly db: Database,
    private readonly rpc: MoneroWalletRpc,
    private readonly playerForIndex: (minor: number) => Promise<{ playerRef: string; address: string } | null>,
    private readonly lookbackBlocks = 2_000,
  ) {}

  async scan(): Promise<DepositObservation[]> {
    const { height: currentHeight } = await this.rpc.call<{ height: number }>("get_height");
    const out: DepositObservation[] = [];
    const seen = new Set<string>();
    for (const t of await this.rpc.incoming(Math.max(0, currentHeight - this.lookbackBlocks))) {
      if (t.subaddr_index.major !== 0) continue;
      const owner = await this.playerForIndex(t.subaddr_index.minor);
      if (!owner) continue;
      seen.add(`${t.txid}:${t.subaddr_index.minor}`);
      out.push({
        currency: "XMR",
        rail: "xmr",
        txid: t.txid,
        vout: t.subaddr_index.minor,
        playerRef: owner.playerRef,
        address: owner.address,
        amount: atomic(t.amount),
        confirmations: t.confirmations ?? 0,
        inChain: !t.double_spend_seen,
        // A non-zero unlock_time locks the output for longer than the normal 10 blocks: never auto-credit.
        holdReason: t.unlock_time && t.unlock_time > 0 ? `unlock_time ${t.unlock_time}` : undefined,
      });
    }
    const shallow = await this.db.query<{ txid: string; vout: number; player_ref: string; address: string; amount: string }>(
      `SELECT txid, vout, player_ref, address, amount::text AS amount FROM deposits
       WHERE currency = 'XMR' AND status IN ('seen', 'credited') AND confirmations < 60`,
    );
    for (const d of shallow.rows) {
      if (seen.has(`${d.txid}:${d.vout}`)) continue;
      let found: RpcTransfer[] | null;
      try {
        found = await this.rpc.transferByTxid(d.txid);
      } catch {
        continue; // Transient RPC failure: retry next tick rather than abort the scan.
      }
      const match = found?.find((t) => t.subaddr_index.minor === Number(d.vout));
      out.push({
        currency: "XMR",
        rail: "xmr",
        txid: d.txid,
        vout: Number(d.vout),
        playerRef: d.player_ref,
        address: d.address,
        amount: BigInt(d.amount),
        confirmations: match?.confirmations ?? 0,
        inChain: found !== null && !match?.double_spend_seen,
      });
    }
    return out;
  }
}
