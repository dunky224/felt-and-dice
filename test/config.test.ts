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

  it("payouts: off in the committed config; when on, each rail needs its deposit rail, names and secrets", () => {
    expect(base().payouts?.enabled).toBe(false);
    const on = () => {
      const c = base();
      c.rails.btc = { ...c.rails.btc, enabled: true, xpub: "vpub-placeholder", lightning: { enabled: true, lndRestUrl: "https://lnd" } };
      c.rails.ltc = { ...c.rails.ltc, enabled: true, xpub: "ttub-placeholder" };
      c.payouts!.enabled = true;
      delete c.payouts!.xmr;
      return c;
    };
    expect(() => validateConfig(on())).not.toThrow();
    const noLn = on();
    noLn.rails.btc.lightning.enabled = false;
    expect(() => validateConfig(noLn)).toThrow(/lightning/);
    const same = on();
    same.payouts!.btc!.warmWallet = same.payouts!.btc!.hotWallet;
    expect(() => validateConfig(same)).toThrow(/must differ/);
    const badName = on();
    badName.payouts!.ltc!.hotWallet = "../other";
    expect(() => validateConfig(badName)).toThrow(/wallet name/);
    const xmr = on();
    xmr.payouts!.xmr = { spendWalletRpcUrl: "http://x", coldAddress: "" };
    expect(() => validateConfig(xmr)).toThrow(/xmr/);
    const env = { DATABASE_URL: "postgres://x", LND_MACAROON_HEX: "ab", BTC_RPC_USER: "u", BTC_RPC_PASS: "p", LTC_RPC_USER: "u", LTC_RPC_PASS: "p" };
    expect(() => loadSecrets(on(), env)).toThrow(/LND_PAYOUT_MACAROON_HEX/);
    const s = loadSecrets(on(), { ...env, LND_PAYOUT_MACAROON_HEX: "cd" });
    expect(s.btcRpc).toEqual({ user: "u", pass: "p" });
    expect(() => loadSecrets(on(), { ...env, LND_PAYOUT_MACAROON_HEX: "cd", BTC_RPC_PASS: "" })).toThrow(/BTC_RPC/);
  });
});
