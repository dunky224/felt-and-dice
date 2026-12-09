/**
 * Configuration. Public values (network, xpubs, endpoints, licence, rail switches) live in
 * config/vellum.json and are committed. Secrets come only from the environment.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Network } from "./wallet/hd.js";

export type Mode = "test" | "real";

export interface VellumConfig {
  mode: Mode;
  network: Network;
  licence: { issuer: string; number: string; url: string };
  rails: {
    btc: { enabled: boolean; xpub: string; esploraUrl: string; lightning: { enabled: boolean; lndRestUrl: string } };
    ltc: { enabled: boolean; xpub: string; esploraUrl: string };
    xmr: { enabled: boolean; walletRpcUrl: string };
  };
  depositPollMs: number;
  /** Hot wallets that pay withdrawals. Off by default; deposits work without it. */
  payouts?: PayoutConfig | undefined;
}

export interface PayoutConfig {
  enabled: boolean;
  /** Core RPC URLs without the wallet path; hotWallet/warmWallet name the Core wallets on that node. */
  btc?: { coreRpcUrl: string; hotWallet: string; warmWallet?: string | undefined; lightning: boolean } | undefined;
  ltc?: { coreRpcUrl: string; hotWallet: string; warmWallet?: string | undefined } | undefined;
  xmr?: { spendWalletRpcUrl: string; warmWalletRpcUrl?: string | undefined; coldAddress: string } | undefined;
}

export interface Secrets {
  databaseUrl: string;
  lndMacaroonHex?: string | undefined;
  xmrRpcUser?: string | undefined;
  xmrRpcPass?: string | undefined;
  btcRpc?: { user: string; pass: string } | undefined;
  ltcRpc?: { user: string; pass: string } | undefined;
  /** LND macaroon allowed to pay (admin) on the hot node; the deposit macaroon can only make invoices. */
  lndPayoutMacaroonHex?: string | undefined;
  xmrSpendRpc?: { user: string; pass: string } | undefined;
  xmrWarmRpc?: { user: string; pass: string } | undefined;
}

export class ConfigError extends Error {}

const PUBLIC_TEST_HOSTS = /mempool\.space|blockstream\.info|litecoinspace\.org/;

/** Validate a parsed config. Refuses real-money mode without a licence number. */
export function validateConfig(cfg: VellumConfig): VellumConfig {
  if (cfg.mode !== "test" && cfg.mode !== "real") throw new ConfigError(`mode must be test or real, got ${String(cfg.mode)}`);
  if (cfg.mode === "real") {
    if (!cfg.licence.number.trim()) throw new ConfigError("real-money mode requires licence.number (see RISKS.md: licence gate)");
    if (!cfg.licence.issuer.trim() || !cfg.licence.url.trim()) throw new ConfigError("real-money mode requires licence.issuer and licence.url");
    if (cfg.network !== "mainnet") throw new ConfigError("real-money mode requires network=mainnet");
    for (const [name, url] of [["btc", cfg.rails.btc.esploraUrl], ["ltc", cfg.rails.ltc.esploraUrl]] as const) {
      if (cfg.rails[name].enabled && PUBLIC_TEST_HOSTS.test(url)) {
        throw new ConfigError(`${name} esploraUrl points at a public explorer; real-money mode needs the self-hosted one`);
      }
    }
  } else if (cfg.network === "mainnet") {
    throw new ConfigError("test mode must not run on mainnet");
  }
  if (cfg.rails.btc.enabled && !cfg.rails.btc.xpub) throw new ConfigError("rails.btc.xpub is required when BTC is enabled");
  if (cfg.rails.ltc.enabled && !cfg.rails.ltc.xpub) throw new ConfigError("rails.ltc.xpub is required when LTC is enabled");
  if (!Number.isInteger(cfg.depositPollMs) || cfg.depositPollMs < 1000) throw new ConfigError("depositPollMs must be >= 1000");
  const p = cfg.payouts;
  if (p?.enabled) {
    if (p.btc && !cfg.rails.btc.enabled) throw new ConfigError("payouts.btc needs rails.btc.enabled");
    if (p.btc?.lightning && !cfg.rails.btc.lightning.enabled) throw new ConfigError("payouts.btc.lightning needs rails.btc.lightning.enabled");
    if (p.ltc && !cfg.rails.ltc.enabled) throw new ConfigError("payouts.ltc needs rails.ltc.enabled");
    if (p.xmr && !cfg.rails.xmr.enabled) throw new ConfigError("payouts.xmr needs rails.xmr.enabled");
    if (p.xmr && !p.xmr.coldAddress) throw new ConfigError("payouts.xmr.coldAddress is required (sweep destination)");
    for (const w of [p.btc?.hotWallet, p.btc?.warmWallet, p.ltc?.hotWallet, p.ltc?.warmWallet]) {
      if (w !== undefined && !/^[\w-]{1,64}$/.test(w)) throw new ConfigError(`bad Core wallet name ${JSON.stringify(w)}`);
    }
    if (p.btc && p.btc.warmWallet === p.btc.hotWallet) throw new ConfigError("payouts.btc warm and hot wallets must differ");
    if (p.ltc && p.ltc.warmWallet === p.ltc.hotWallet) throw new ConfigError("payouts.ltc warm and hot wallets must differ");
  }
  return cfg;
}

export function loadConfig(path = join(import.meta.dirname, "..", "config", "vellum.json")): VellumConfig {
  return validateConfig(JSON.parse(readFileSync(path, "utf8")) as VellumConfig);
}

export function loadSecrets(cfg: VellumConfig, env: NodeJS.ProcessEnv = process.env): Secrets {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new ConfigError("DATABASE_URL is required");
  const pair = (u: string | undefined, p: string | undefined) => (u && p ? { user: u, pass: p } : undefined);
  const s: Secrets = {
    databaseUrl, lndMacaroonHex: env.LND_MACAROON_HEX, xmrRpcUser: env.XMR_RPC_USER, xmrRpcPass: env.XMR_RPC_PASS,
    btcRpc: pair(env.BTC_RPC_USER, env.BTC_RPC_PASS), ltcRpc: pair(env.LTC_RPC_USER, env.LTC_RPC_PASS),
    lndPayoutMacaroonHex: env.LND_PAYOUT_MACAROON_HEX,
    xmrSpendRpc: pair(env.XMR_SPEND_RPC_USER, env.XMR_SPEND_RPC_PASS), xmrWarmRpc: pair(env.XMR_WARM_RPC_USER, env.XMR_WARM_RPC_PASS),
  };
  const p = cfg.payouts;
  if (p?.enabled) {
    if (p.btc && !s.btcRpc) throw new ConfigError("BTC_RPC_USER and BTC_RPC_PASS are required for BTC payouts");
    if (p.btc?.lightning && !s.lndPayoutMacaroonHex) throw new ConfigError("LND_PAYOUT_MACAROON_HEX is required for Lightning payouts");
    if (p.ltc && !s.ltcRpc) throw new ConfigError("LTC_RPC_USER and LTC_RPC_PASS are required for LTC payouts");
    if (p.xmr && cfg.mode === "real" && !s.xmrSpendRpc) throw new ConfigError("XMR_SPEND_RPC_USER and XMR_SPEND_RPC_PASS are required for XMR payouts");
    if (p.xmr?.warmWalletRpcUrl && cfg.mode === "real" && !s.xmrWarmRpc) throw new ConfigError("XMR_WARM_RPC_USER and XMR_WARM_RPC_PASS are required for the XMR warm wallet");
  }
  if (cfg.rails.btc.enabled && cfg.rails.btc.lightning.enabled && !s.lndMacaroonHex) throw new ConfigError("LND_MACAROON_HEX is required for Lightning");
  if (cfg.rails.xmr.enabled && cfg.mode === "real" && (!s.xmrRpcUser || !s.xmrRpcPass)) {
    throw new ConfigError("XMR_RPC_USER and XMR_RPC_PASS are required in real-money mode");
  }
  return s;
}
