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
}

export interface Secrets {
  databaseUrl: string;
  lndMacaroonHex?: string | undefined;
  xmrRpcUser?: string | undefined;
  xmrRpcPass?: string | undefined;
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
  return cfg;
}

export function loadConfig(path = join(import.meta.dirname, "..", "config", "vellum.json")): VellumConfig {
  return validateConfig(JSON.parse(readFileSync(path, "utf8")) as VellumConfig);
}

export function loadSecrets(cfg: VellumConfig, env: NodeJS.ProcessEnv = process.env): Secrets {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new ConfigError("DATABASE_URL is required");
  const s: Secrets = { databaseUrl, lndMacaroonHex: env.LND_MACAROON_HEX, xmrRpcUser: env.XMR_RPC_USER, xmrRpcPass: env.XMR_RPC_PASS };
  if (cfg.rails.btc.enabled && cfg.rails.btc.lightning.enabled && !s.lndMacaroonHex) throw new ConfigError("LND_MACAROON_HEX is required for Lightning");
  if (cfg.rails.xmr.enabled && cfg.mode === "real" && (!s.xmrRpcUser || !s.xmrRpcPass)) {
    throw new ConfigError("XMR_RPC_USER and XMR_RPC_PASS are required in real-money mode");
  }
  return s;
}
