import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { ConfigError, loadConfig, loadSecrets, validateConfig, type VellumConfig } from "../src/config.js";

const base = (): VellumConfig => JSON.parse(JSON.stringify(loadConfig(join(import.meta.dirname, "..", "config", "vellum.json"))));

describe("config and licence gate", () => {
  it("the committed config is a valid test-mode config with no licence claim", () => {
    const c = base();
    expect(c.mode).toBe("test");
    expect(c.network).not.toBe("mainnet");
  });

  it("refuses real-money mode without a licence number", () => {
    const c = { ...base(), mode: "real" as const, network: "mainnet" as const };
    expect(() => validateConfig(c)).toThrow(/licence\.number/);
    c.licence = { issuer: "Anjouan Offshore Finance Authority", number: "ALSI-000000000-FI1", url: "https://example.org/verify" };
    expect(() => validateConfig(c)).not.toThrow();
  });

  it("refuses real-money mode on a test network or with public explorers", () => {
    const c = { ...base(), mode: "real" as const, licence: { issuer: "A", number: "1", url: "u" } };
    expect(() => validateConfig(c)).toThrow(/mainnet/);
    c.network = "mainnet";
    c.rails.btc = { ...c.rails.btc, enabled: true, xpub: "zpub..." };
    expect(() => validateConfig(c)).toThrow(/self-hosted/);
  });

  it("refuses test mode on mainnet and enabled rails without keys", () => {
    expect(() => validateConfig({ ...base(), network: "mainnet" })).toThrow(ConfigError);
    const c = base();
    c.rails.ltc.enabled = true;
    expect(() => validateConfig(c)).toThrow(/ltc\.xpub/);
  });

  it("reads secrets only from the environment", () => {
    const c = base();
    expect(() => loadSecrets(c, {})).toThrow(/DATABASE_URL/);
    c.rails.btc = { ...c.rails.btc, enabled: true, xpub: "x", lightning: { enabled: true, lndRestUrl: "https://lnd" } };
    expect(() => loadSecrets(c, { DATABASE_URL: "postgres://x" })).toThrow(/LND_MACAROON_HEX/);
    expect(loadSecrets(c, { DATABASE_URL: "postgres://x", LND_MACAROON_HEX: "ab" }).lndMacaroonHex).toBe("ab");
  });
});
