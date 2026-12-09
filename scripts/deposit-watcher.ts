/** Deposit watcher process: polls every enabled rail and credits the ledger. */
import pg from "pg";
import { loadConfig, loadSecrets } from "../src/config.js";
import { PgDatabase } from "../src/db/index.js";
import { AddressBook } from "../src/wallet/addresses.js";
import { DepositProcessor } from "../src/wallet/deposits.js";
import { EsploraClient, EsploraDepositSource } from "../src/wallet/esplora.js";
import { parseExtendedPublicKey } from "../src/wallet/hd.js";
import { LightningDeposits, LndRestClient } from "../src/wallet/lightning.js";
import { MoneroDepositSource, MoneroWalletRpc } from "../src/wallet/monero.js";
import { sampleCoinGecko } from "../src/wallet/prices.js";
import { DepositWatcher, type DepositSource } from "../src/wallet/watcher.js";

const cfg = loadConfig();
const secrets = loadSecrets(cfg);
const db = new PgDatabase(new pg.Pool({ connectionString: secrets.databaseUrl }));
const { rails, network } = cfg;

const xmr = rails.xmr.enabled
  ? new MoneroWalletRpc(rails.xmr.walletRpcUrl, secrets.xmrRpcUser && secrets.xmrRpcPass ? { user: secrets.xmrRpcUser, pass: secrets.xmrRpcPass } : undefined)
  : undefined;
const book = new AddressBook(db, {
  network,
  accounts: {
    ...(rails.btc.enabled ? { BTC: parseExtendedPublicKey(rails.btc.xpub, network) } : {}),
    ...(rails.ltc.enabled ? { LTC: parseExtendedPublicKey(rails.ltc.xpub, network) } : {}),
  },
  monero: xmr,
});

const sources: DepositSource[] = [];
if (rails.btc.enabled) {
  const s = new EsploraDepositSource("BTC", new EsploraClient(rails.btc.esploraUrl), db, () => book.watchList("BTC"));
  sources.push({ name: "btc-onchain", scan: () => s.scan() });
  if (rails.btc.lightning.enabled) {
    const ln = new LightningDeposits(db, new LndRestClient(rails.btc.lightning.lndRestUrl, secrets.lndMacaroonHex!));
    sources.push({ name: "btc-lightning", scan: () => ln.scan(), onCredited: (o) => ln.markSettled(o.txid) });
  }
}
if (rails.ltc.enabled) {
  const s = new EsploraDepositSource("LTC", new EsploraClient(rails.ltc.esploraUrl), db, () => book.watchList("LTC"));
  sources.push({ name: "ltc-onchain", scan: () => s.scan() });
}
if (xmr) {
  const s = new MoneroDepositSource(db, xmr, (i) => book.playerForXmrIndex(i));
  sources.push({ name: "xmr", scan: () => s.scan() });
}
if (sources.length === 0) {
  console.error("no rails enabled in config/vellum.json; nothing to watch");
  process.exit(1);
}

const watcher = new DepositWatcher(new DepositProcessor(db), sources);
watcher.start(cfg.depositPollMs);
const priceTimer = setInterval(() => sampleCoinGecko(db).catch((e) => console.error(JSON.stringify({ event: "price_sample_failed", error: String(e) }))), 60_000);
void sampleCoinGecko(db).catch(() => undefined);
console.log(JSON.stringify({ event: "deposit_watcher_started", mode: cfg.mode, network, sources: sources.map((s) => s.name) }));

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    watcher.stop();
    clearInterval(priceTimer);
    await db.close();
    process.exit(0);
  });
}
