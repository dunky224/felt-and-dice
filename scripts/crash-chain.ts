/**
 * Crash hash-chain admin.
 *   create <length>                      generate a chain; prints the terminal hash to publish
 *   activate <chainId> <blockHeight>     after publishing the terminal hash AND announcing the block height,
 *                                        once that block is mined: use its hash as the public salt
 * Procedure (docs/spec/fairness.md): publish terminal hash + future block height → wait for the block →
 * activate. Nobody, including us, knows the salt when the chain is committed.
 */
import pg from "pg";
import { CrashEngine } from "../src/bets/crash.js";
import { loadConfig } from "../src/config.js";
import { PgDatabase } from "../src/db/index.js";
import { EsploraClient } from "../src/wallet/esplora.js";

const [cmd, a, b] = process.argv.slice(2);
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const db = new PgDatabase(new pg.Pool({ connectionString: url }));
const engine = new CrashEngine(db);
try {
  if (cmd === "create") {
    const length = Number(a ?? 1_000_000);
    const r = await engine.createChain(length);
    console.log(JSON.stringify({ chainId: r.chainId, length, terminalHash: r.terminalHash, next: "publish terminalHash and a future BTC block height, then run: activate <chainId> <height>" }));
  } else if (cmd === "activate") {
    if (!a || !b) throw new Error("usage: activate <chainId> <blockHeight>");
    const height = Number(b);
    const esplora = new EsploraClient(loadConfig().rails.btc.esploraUrl);
    const tip = await esplora.tipHeight();
    if (tip < height + 2) throw new Error(`block ${height} needs 2 confirmations first (tip ${tip})`);
    const hash = await esplora.blockHashAtHeight(height);
    await engine.activateChain(a, hash, `bitcoin block ${height}`);
    console.log(JSON.stringify({ chainId: a, salt: hash, source: `bitcoin block ${height}` }));
  } else {
    console.error("usage: crash-chain.ts create <length> | activate <chainId> <blockHeight>");
    process.exitCode = 1;
  }
} finally {
  await db.close();
}
