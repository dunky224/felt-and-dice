/**
 * BTC/LTC on-chain deposit source over an Esplora-compatible HTTP API
 * (self-hosted electrs/esplora in production; mempool.space / litecoinspace.org on testnet).
 */
import type { Database } from "../db/index.js";
import type { DepositObservation } from "./deposits.js";
import type { ChainCurrency } from "./hd.js";
import type { OwnedAddress } from "./addresses.js";

interface EsploraTx {
  txid: string;
  status: { confirmed: boolean; block_height?: number };
  vout: { scriptpubkey_address?: string; value: number }[];
}

export class EsploraClient {
  constructor(private readonly baseUrl: string, private readonly fetchImpl: typeof fetch = fetch) {}

  private async get(path: string): Promise<Response> {
    const res = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, "")}${path}`);
    return res;
  }

  async tipHeight(): Promise<number> {
    const res = await this.get("/blocks/tip/height");
    if (!res.ok) throw new Error(`esplora tip HTTP ${res.status}`);
    const h = Number((await res.text()).trim());
    if (!Number.isSafeInteger(h) || h < 0) throw new Error("esplora returned a bad tip height");
    return h;
  }

  async blockHashAtHeight(height: number): Promise<string> {
    const res = await this.get(`/block-height/${height}`);
    if (!res.ok) throw new Error(`esplora block-height HTTP ${res.status}`);
    const hash = (await res.text()).trim();
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("esplora returned a bad block hash");
    return hash;
  }

  /** Mempool txs plus the newest confirmed txs touching the address. */
  async addressTxs(address: string): Promise<EsploraTx[]> {
    const res = await this.get(`/address/${encodeURIComponent(address)}/txs`);
    if (!res.ok) throw new Error(`esplora address HTTP ${res.status}`);
    return (await res.json()) as EsploraTx[];
  }

  /** Null when the node no longer knows the tx (dropped or reorged out and not in mempool). */
  async txStatus(txid: string): Promise<{ confirmed: boolean; block_height?: number } | null> {
    const res = await this.get(`/tx/${txid}/status`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`esplora tx status HTTP ${res.status}`);
    return (await res.json()) as { confirmed: boolean; block_height?: number };
  }
}

function confirmationsAt(tip: number, status: { confirmed: boolean; block_height?: number }): number {
  if (!status.confirmed || status.block_height === undefined) return 0;
  return Math.max(0, tip - status.block_height + 1);
}

function toSats(value: number): bigint {
  // Esplora reports output values as integer satoshis/litoshis.
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`bad output value ${value}`);
  return BigInt(value);
}

export class EsploraDepositSource {
  constructor(
    private readonly currency: ChainCurrency,
    private readonly client: EsploraClient,
    private readonly db: Database,
    private readonly watchList: () => Promise<OwnedAddress[]>,
  ) {}

  async scan(): Promise<DepositObservation[]> {
    const tip = await this.client.tipHeight();
    const out: DepositObservation[] = [];
    const seen = new Set<string>();
    for (const owned of await this.watchList()) {
      for (const tx of await this.client.addressTxs(owned.address)) {
        tx.vout.forEach((o, vout) => {
          if (o.scriptpubkey_address !== owned.address || o.value <= 0) return;
          seen.add(`${tx.txid}:${vout}`);
          out.push({
            currency: this.currency,
            rail: "onchain",
            txid: tx.txid,
            vout,
            playerRef: owned.playerRef,
            address: owned.address,
            amount: toSats(o.value),
            confirmations: confirmationsAt(tip, tx.status),
            inChain: true,
          });
        });
      }
    }
    // Recheck shallow deposits the address listing didn't return: a 404 means the tx left the chain.
    const shallow = await this.db.query<{ txid: string; vout: number; player_ref: string; address: string; amount: string }>(
      `SELECT txid, vout, player_ref, address, amount::text AS amount FROM deposits
       WHERE currency = $1 AND rail = 'onchain' AND status IN ('seen', 'credited') AND confirmations < 100`,
      [this.currency],
    );
    for (const d of shallow.rows) {
      if (seen.has(`${d.txid}:${d.vout}`)) continue;
      let status: Awaited<ReturnType<EsploraClient["txStatus"]>>;
      try {
        status = await this.client.txStatus(d.txid);
      } catch {
        continue; // Transient lookup failure: leave this deposit as it is and retry next tick.
      }
      out.push({
        currency: this.currency,
        rail: "onchain",
        txid: d.txid,
        vout: Number(d.vout),
        playerRef: d.player_ref,
        address: d.address,
        amount: BigInt(d.amount),
        confirmations: status ? confirmationsAt(tip, status) : 0,
        inChain: status !== null,
      });
    }
    return out;
  }
}
