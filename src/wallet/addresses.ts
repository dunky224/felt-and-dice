/**
 * Deposit addresses per player.
 * BTC/LTC: a fresh BIP84 address from the account xpub; a new one is issued once the
 * current one has received a deposit (no address reuse). XMR: one subaddress per player.
 */
import type { HDKey } from "@scure/bip32";
import type { Database, Db } from "../db/index.js";
import type { Currency } from "../money/units.js";
import { deriveReceiveAddress, type ChainCurrency, type Network } from "./hd.js";

export interface SubaddressCreator {
  createSubaddress(label: string): Promise<{ address: string; index: number }>;
}

export interface AddressBookConfig {
  network: Network;
  accounts: Partial<Record<ChainCurrency, HDKey>>;
  monero?: SubaddressCreator | undefined;
}

export interface OwnedAddress {
  address: string;
  playerRef: string;
  currency: Currency;
  index: number;
}

export class AddressBook {
  constructor(private readonly db: Database, private readonly cfg: AddressBookConfig) {}

  /** The address a player should deposit `currency` to right now. */
  async depositAddress(playerRef: string, currency: Currency): Promise<string> {
    if (currency === "XMR") return this.moneroAddress(playerRef);
    const account = this.cfg.accounts[currency];
    if (!account) throw new Error(`${currency} xpub is not configured`);
    return this.db.transaction(async (tx) => {
      const current = await tx.query<{ address: string; used: boolean }>(
        `SELECT w.address, EXISTS (SELECT 1 FROM deposits d WHERE d.currency = w.currency AND d.address = w.address) AS used
         FROM wallet_addresses w WHERE w.player_ref = $1 AND w.currency = $2 ORDER BY w.id DESC LIMIT 1`,
        [playerRef, currency],
      );
      const row = current.rows[0];
      if (row && !row.used) return row.address;
      return this.allocate(tx, playerRef, currency, account);
    });
  }

  private async allocate(tx: Db, playerRef: string, currency: ChainCurrency, account: HDKey): Promise<string> {
    const cur = await tx.query<{ i: number }>(
      "UPDATE wallet_address_cursors SET next_index = next_index + 1 WHERE currency = $1 RETURNING next_index - 1 AS i",
      [currency],
    );
    const index = Number(cur.rows[0]!.i);
    const address = deriveReceiveAddress(account, index, currency, this.cfg.network);
    await tx.query(
      "INSERT INTO wallet_addresses (currency, player_ref, address, derivation_index) VALUES ($1, $2, $3, $4)",
      [currency, playerRef, address, index],
    );
    return address;
  }

  private async moneroAddress(playerRef: string): Promise<string> {
    const existing = await this.db.query<{ address: string }>(
      "SELECT address FROM wallet_addresses WHERE player_ref = $1 AND currency = 'XMR' LIMIT 1",
      [playerRef],
    );
    if (existing.rows[0]) return existing.rows[0].address;
    if (!this.cfg.monero) throw new Error("XMR wallet is not configured");
    const sub = await this.cfg.monero.createSubaddress(`player:${playerRef}`);
    await this.db.query(
      `INSERT INTO wallet_addresses (currency, player_ref, address, derivation_index) VALUES ('XMR', $1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [playerRef, sub.address, sub.index],
    );
    // If another request won the race, return the stored one; the extra subaddress simply stays unused.
    const stored = await this.db.query<{ address: string }>(
      "SELECT address FROM wallet_addresses WHERE player_ref = $1 AND currency = 'XMR' ORDER BY id LIMIT 1",
      [playerRef],
    );
    return stored.rows[0]!.address;
  }

  /** Addresses the on-chain watcher should poll: recently issued, or holding a not-yet-final deposit. */
  async watchList(currency: ChainCurrency, issuedWithinDays = 7): Promise<OwnedAddress[]> {
    const r = await this.db.query<{ address: string; player_ref: string; derivation_index: number }>(
      `SELECT w.address, w.player_ref, w.derivation_index FROM wallet_addresses w
       WHERE w.currency = $1 AND (
         w.created_at > now() - make_interval(days => $2)
         OR EXISTS (SELECT 1 FROM deposits d WHERE d.currency = w.currency AND d.address = w.address
                    AND (d.status = 'seen' OR (d.status = 'credited' AND d.confirmations < 100))))`,
      [currency, issuedWithinDays],
    );
    return r.rows.map((x) => ({ address: x.address, playerRef: x.player_ref, currency, index: Number(x.derivation_index) }));
  }

  /** Map an XMR subaddress minor index to its player. */
  async playerForXmrIndex(index: number): Promise<{ playerRef: string; address: string } | null> {
    const r = await this.db.query<{ player_ref: string; address: string }>(
      "SELECT player_ref, address FROM wallet_addresses WHERE currency = 'XMR' AND derivation_index = $1",
      [index],
    );
    const row = r.rows[0];
    return row ? { playerRef: row.player_ref, address: row.address } : null;
  }
}
