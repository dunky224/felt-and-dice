/** Builds the withdrawal service and custody manager from config. Shared by the API server and the worker. */
import type { Secrets, VellumConfig } from "../config.js";
import type { Database } from "../db/index.js";
import type { Currency } from "../money/units.js";
import { coldSweepAddresses, CustodyManager, type CustodyConfig } from "./custody.js";
import { parseExtendedPublicKey } from "./hd.js";
import { CoreHotWallet, CoreRpc, hotWalletRail, LndPayout, MoneroHotWallet } from "./payout.js";
import { kycTierFromDb, WithdrawalService, type RailKey, type WithdrawalDeps } from "./withdrawals.js";
import type { WithdrawalRail } from "./payout.js";

export interface Payouts {
  withdrawals: WithdrawalService;
  custody: CustodyManager;
  enabledRails: RailKey[];
}

const wallet = (url: string, name: string) => `${url.replace(/\/$/, "")}/wallet/${encodeURIComponent(name)}`;

export function buildPayouts(db: Database, cfg: VellumConfig, secrets: Secrets): Payouts {
  const p = cfg.payouts;
  const rails: Partial<Record<RailKey, WithdrawalRail>> = {};
  const custody: Partial<Record<Currency, CustodyConfig>> = {};
  const deps: WithdrawalDeps = { network: cfg.network, rails, kycTier: kycTierFromDb(db) };

  if (p?.enabled && p.btc) {
    const hot = new CoreHotWallet("BTC", new CoreRpc(wallet(p.btc.coreRpcUrl, p.btc.hotWallet), secrets.btcRpc!));
    const warm = p.btc.warmWallet ? new CoreHotWallet("BTC", new CoreRpc(wallet(p.btc.coreRpcUrl, p.btc.warmWallet), secrets.btcRpc!)) : undefined;
    rails["BTC:onchain"] = hotWalletRail(hot);
    deps.btcFeeRate = () => hot.feeRateSatPerVb();
    custody.BTC = { hot, warm, coldAddress: coldSweepAddresses(db, parseExtendedPublicKey(cfg.rails.btc.xpub, cfg.network), "BTC", cfg.network) };
    if (p.btc.lightning) {
      const lnd = new LndPayout(cfg.rails.btc.lightning.lndRestUrl, secrets.lndPayoutMacaroonHex!);
      rails["BTC:lightning"] = lnd;
      deps.invoices = lnd;
    }
  }
  if (p?.enabled && p.ltc) {
    const hot = new CoreHotWallet("LTC", new CoreRpc(wallet(p.ltc.coreRpcUrl, p.ltc.hotWallet), secrets.ltcRpc!));
    const warm = p.ltc.warmWallet ? new CoreHotWallet("LTC", new CoreRpc(wallet(p.ltc.coreRpcUrl, p.ltc.warmWallet), secrets.ltcRpc!)) : undefined;
    rails["LTC:onchain"] = hotWalletRail(hot);
    custody.LTC = { hot, warm, coldAddress: coldSweepAddresses(db, parseExtendedPublicKey(cfg.rails.ltc.xpub, cfg.network), "LTC", cfg.network) };
  }
  if (p?.enabled && p.xmr) {
    const hot = new MoneroHotWallet(p.xmr.spendWalletRpcUrl, secrets.xmrSpendRpc);
    const warm = p.xmr.warmWalletRpcUrl ? new MoneroHotWallet(p.xmr.warmWalletRpcUrl, secrets.xmrWarmRpc) : undefined;
    rails["XMR:xmr"] = hotWalletRail(hot);
    deps.xmrValidate = (address) => hot.validateAddress(address);
    const cold = p.xmr.coldAddress;
    custody.XMR = { hot, warm, coldAddress: async () => cold };
  }
  return { withdrawals: new WithdrawalService(db, deps), custody: new CustodyManager(db, custody), enabledRails: Object.keys(rails) as RailKey[] };
}
