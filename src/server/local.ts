/**
 * Local play: starts a private PostgreSQL inside the app's data folder (no Docker, no install),
 * migrates it, starts the game server and opens the browser. Chips and accounts persist between runs.
 *
 *   npm run play
 * Env: PLAY_DATA_DIR (default ./local-data), PORT (default 3000), PG_PORT (default 54329), NO_OPEN=1 to skip the browser.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { AccountService } from "../accounts/service.js";
import { PgAccountStore } from "../accounts/pgStore.js";
import { migrate } from "../db/migrate.js";
import { PgLedgerPort } from "../ledger/port.js";
import { createApp } from "./http.js";
import { PlayService } from "./play.js";

const dataDir = join(process.env.PLAY_DATA_DIR ?? join(process.cwd(), "local-data"), "db");
const pgPort = Number(process.env.PG_PORT ?? 54329);
const port = Number(process.env.PORT ?? 3000);
const password = "local-only";

const db = new EmbeddedPostgres({ databaseDir: dataDir, user: "felt", password, port: pgPort, persistent: true, postgresFlags: ["-c", "listen_addresses=127.0.0.1"], onLog: () => {}, onError: (e) => console.error(String(e)) });
const fresh = !existsSync(join(dataDir, "PG_VERSION"));
if (fresh) { console.log("Setting up your private game database (first run only)..."); await db.initialise(); }
await db.start();
if (fresh) await db.createDatabase("felt_and_dice");

const pool = new pg.Pool({ connectionString: `postgres://felt:${password}@127.0.0.1:${pgPort}/felt_and_dice` });
await migrate(pool, (m) => console.log(m));

const accounts = new AccountService(new PgAccountStore(pool), new PgLedgerPort(pool), {
  sendPasswordReset: async (to, token) => console.log(`\nPassword reset for ${to}: open http://localhost:${port}/reset?token=${token}\n`),
});
const server = createApp({ pool, accounts, play: new PlayService(pool), staticDir: join(import.meta.dirname, "..", "..", "web", "dist") });
await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
const url = `http://localhost:${port}`;
console.log(`\nFelt & Dice is running at ${url}\nKeep this window open while you play. Press Ctrl+C to stop.\n`);

if (!process.env.NO_OPEN) {
  const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  console.log("Stopping...");
  server.close();
  await pool.end().catch(() => {});
  await db.stop().catch(() => {});
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
