/**
 * Watch-only HD address derivation (BIP32 / BIP84 native segwit) for BTC and LTC.
 *
 * The server holds only the account-level extended *public* key (xpub/zpub/
 * tpub/vpub/Ltub/Mtub…). It derives receive addresses at m/0/i relative to
 * that account. Private keys never touch this process.
 */
import { HDKey } from "@scure/bip32";
import { base58check, bech32 } from "@scure/base";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";

export type ChainCurrency = "BTC" | "LTC";
export type Network = "mainnet" | "testnet" | "regtest";

const HRP: Record<ChainCurrency, Record<Network, string>> = {
  BTC: { mainnet: "bc", testnet: "tb", regtest: "bcrt" },
  LTC: { mainnet: "ltc", testnet: "tltc", regtest: "rltc" },
};

/** Version bytes of extended public keys we accept, mapped to the network they belong to. */
const PUBLIC_VERSIONS: Record<number, "mainnet" | "test"> = {
  0x0488b21e: "mainnet", // xpub
  0x04b24746: "mainnet", // zpub (BIP84)
  0x019da462: "mainnet", // Ltub (Litecoin)
  0x01b26ef6: "mainnet", // Mtub (Litecoin BIP49)
  0x043587cf: "test", // tpub
  0x045f1cf6: "test", // vpub (BIP84 testnet)
  0x0436f6e1: "test", // ttub (Litecoin testnet)
};
const PRIVATE_VERSIONS = new Set([0x0488ade4, 0x04b2430c, 0x019d9cfe, 0x04358394, 0x045f18bc]);

const b58 = base58check(sha256);

/** Parse any supported account-level extended public key. Throws on private keys. */
export function parseExtendedPublicKey(extended: string, network: Network): HDKey {
  let raw: Uint8Array;
  try {
    raw = b58.decode(extended.trim());
  } catch {
    throw new Error("extended key is not valid base58check");
  }
  if (raw.length !== 78) throw new Error(`extended key must be 78 bytes, got ${raw.length}`);
  const version = ((raw[0]! << 24) | (raw[1]! << 16) | (raw[2]! << 8) | raw[3]!) >>> 0;
  if (PRIVATE_VERSIONS.has(version)) throw new Error("refusing an extended PRIVATE key: configure the account xpub only");
  const kind = PUBLIC_VERSIONS[version];
  if (!kind) throw new Error(`unsupported extended key version 0x${version.toString(16)}`);
  if ((kind === "mainnet") !== (network === "mainnet")) {
    throw new Error(`extended key is for ${kind === "mainnet" ? "mainnet" : "a test network"} but network is ${network}`);
  }
  // Normalise to the standard xpub version so the BIP32 library accepts it; the version only labels the key.
  const normalised = new Uint8Array(raw);
  normalised.set([0x04, 0x88, 0xb2, 0x1e], 0);
  const key = HDKey.fromExtendedKey(b58.encode(normalised));
  if (key.privateKey) throw new Error("refusing an extended PRIVATE key");
  return key;
}

export function hash160(data: Uint8Array): Uint8Array {
  return ripemd160(sha256(data));
}

/** P2WPKH (witness v0) address for a compressed public key. */
export function p2wpkhAddress(publicKey: Uint8Array, currency: ChainCurrency, network: Network): string {
  if (publicKey.length !== 33) throw new Error("expected a 33-byte compressed public key");
  const program = hash160(publicKey);
  return bech32.encode(HRP[currency][network], [0, ...bech32.toWords(program)]);
}

/** Receive address `index` (path m/0/index below the account key). */
export function deriveReceiveAddress(account: HDKey, index: number, currency: ChainCurrency, network: Network): string {
  if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) throw new RangeError(`invalid address index ${index}`);
  const child = account.deriveChild(0).deriveChild(index);
  if (!child.publicKey) throw new Error("derivation produced no public key");
  return p2wpkhAddress(child.publicKey, currency, network);
}

/** True if `address` is a well-formed P2WPKH/P2WSH address for this currency and network. */
export function isSegwitAddress(address: string, currency: ChainCurrency, network: Network): boolean {
  try {
    const { prefix, words } = bech32.decode(address as `${string}1${string}`);
    if (prefix !== HRP[currency][network] || words[0] !== 0) return false;
    const program = bech32.fromWords(words.slice(1));
    return program.length === 20 || program.length === 32;
  } catch {
    return false;
  }
}
