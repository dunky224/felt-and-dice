/**
 * Local, offline validation of withdrawal destinations. The node also validates at send time;
 * this catches typos and wrong-network addresses before any money is reserved.
 */
import { base58, base58check, bech32, bech32m } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import type { Currency } from "../money/units.js";
import type { Network } from "./hd.js";

const HRP = {
  BTC: { mainnet: "bc", testnet: "tb", regtest: "bcrt" },
  LTC: { mainnet: "ltc", testnet: "tltc", regtest: "rltc" },
} as const;

/** Base58 version bytes for P2PKH / P2SH. */
const B58_VERSIONS = {
  BTC: { mainnet: [0x00, 0x05], testnet: [0x6f, 0xc4], regtest: [0x6f, 0xc4] },
  LTC: { mainnet: [0x30, 0x32, 0x05], testnet: [0x6f, 0x3a, 0xc4], regtest: [0x6f, 0x3a, 0xc4] },
} as const;

const b58c = base58check(sha256);

function segwit(address: string, currency: "BTC" | "LTC", network: Network): boolean {
  const lower = address.toLowerCase();
  if (address !== lower && address !== address.toUpperCase()) return false; // mixed case is invalid bech32
  const hrp = HRP[currency][network];
  if (!lower.startsWith(`${hrp}1`)) return false;
  for (const codec of [bech32, bech32m]) {
    try {
      const { prefix, words } = codec.decode(lower as `${string}1${string}`, 90);
      if (prefix !== hrp) continue;
      const version = words[0]!;
      const program = codec.fromWords(words.slice(1));
      if (version === 0 && codec === bech32) return program.length === 20 || program.length === 32;
      if (version === 1 && codec === bech32m) return program.length === 32; // taproot
      // Future witness versions are refused until we have tested sending to them.
      return false;
    } catch {
      // try the other checksum
    }
  }
  return false;
}

function legacy(address: string, currency: "BTC" | "LTC", network: Network): boolean {
  try {
    const raw = b58c.decode(address);
    return raw.length === 21 && (B58_VERSIONS[currency][network] as readonly number[]).includes(raw[0]!);
  } catch {
    return false;
  }
}

/**
 * Monero: standard (95 chars) or integrated (106) address, Monero base58 alphabet, network prefix.
 * Checksum is checked by monero-wallet-rpc `validate_address` at request time.
 */
function monero(address: string, network: Network): boolean {
  if (address.length !== 95 && address.length !== 106) return false;
  try {
    base58.decode(address.slice(0, 11)); // alphabet check on a prefix block
  } catch {
    return false;
  }
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(address)) return false;
  const first = address[0]!;
  return network === "mainnet" ? first === "4" || first === "8" : "579AB".includes(first);
}

export function isValidWithdrawalAddress(currency: Currency, network: Network, address: string): boolean {
  if (typeof address !== "string" || address.length < 14 || address.length > 120 || address.trim() !== address) return false;
  if (currency === "XMR") return monero(address, network);
  return segwit(address, currency, network) || legacy(address, currency, network);
}

/** BOLT11 prefix for the network (regtest checked before mainnet: "lnbcrt" starts with "lnbc"). */
export function isLightningInvoiceForNetwork(invoice: string, network: Network): boolean {
  const s = invoice.toLowerCase();
  if (!/^ln[a-z]+[0-9]*[munp]?1[02-9ac-hj-np-z]+$/.test(s) || s.length > 2000) return false;
  if (s.startsWith("lnbcrt")) return network === "regtest";
  if (s.startsWith("lnbc")) return network === "mainnet";
  if (s.startsWith("lntbs") || s.startsWith("lntb")) return network === "testnet";
  return false;
}
