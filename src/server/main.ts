import { join } from "node:path";
import pg from "pg";
import { AccountService } from "../accounts/service.js";
import { PgAccountStore } from "../accounts/pgStore.js";
import { PgLedgerPort } from "../ledger/port.js";
import { createApp } from "./http.js";
import { PlayService } from "./play.js";
import { BetService } from "../bets/service.js";
import { CrashEngine } from "../bets/crash.js";
import { MinesService } from "../bets/mines.js";
import { PgDatabase } from "../db/index.js";
import { MoneyLedger } from "../money/ledger.js";
import { loadConfig, loadSecrets } from "../config.js";
import { buildPayouts } from "../wallet/payout-setup.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const pool = new pg.Pool({ connectionString: url });
const accounts = new AccountService(new PgAccountStore(pool), new PgLedgerPort(pool), {
  // Replace with a real mail provider before launch. In development the reset link is printed to the log.
  sendPasswordReset: async (to, token) => console.log(`[dev mailer] password reset for ${to}: /reset?token=${token}`),
});
const db = new PgDatabase(pool);
const cfg = loadConfig();
// The API only takes requests; the send worker runs as its own process (scripts/withdrawal-worker.ts).
const { withdrawals } = buildPayouts(db, cfg, loadSecrets(cfg));
const bets = new BetService(db);
const crash = new CrashEngine(db);
crash.run(100);
const server = createApp({
  pool, accounts, play: new PlayService(pool),
  v1: { bets, ledger: new MoneyLedger(db), crash, mines: new MinesService(db, bets), withdrawals },
  staticDir: process.env.STATIC_DIR ?? join(import.meta.dirname, "..", "..", "web", "dist"),
  secureCookies: process.env.NODE_ENV === "production",
});
const port = Number(process.env.PORT ?? 3000);
server.listen(port, () => console.log(`Felt & Dice listening on :${port}`));
