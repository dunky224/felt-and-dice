/**
 * Withdrawal worker: sends approved withdrawals, reconciles unknown sends, watches latency and
 * keeps the hot wallets inside their float. Run exactly as many copies as you like: claims use
 * row locks, so two workers never pay the same withdrawal.
 */
import pg from "pg";
import { loadConfig, loadSecrets } from "../src/config.js";
import { PgDatabase } from "../src/db/index.js";
import { deliverAlerts } from "../src/ops/alerts.js";
import { buildPayouts } from "../src/wallet/payout-setup.js";

const SEND_EVERY_MS = 2_000;
const RECONCILE_EVERY_MS = 60_000;
const CUSTODY_EVERY_MS = 5 * 60_000;

const cfg = loadConfig();
const db = new PgDatabase(new pg.Pool({ connectionString: loadSecrets(cfg).databaseUrl }));
const { withdrawals, custody, enabledRails } = buildPayouts(db, cfg, loadSecrets(cfg));
if (enabledRails.length === 0) {
  console.error("payouts are not enabled in config/vellum.json; nothing to do");
  process.exit(1);
}

const log = (event: string, data: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ event, at: new Date().toISOString(), ...data }, (_, v) => (typeof v === "bigint" ? v.toString() : v)));

/** Run `job` every `ms`, never overlapping itself. */
function every(name: string, ms: number, job: () => Promise<unknown>): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await job();
      if (r && (typeof r !== "number" || r > 0)) log(name, { result: r });
    } catch (e) {
      log(`${name}_failed`, { error: e instanceof Error ? e.message : String(e) });
    } finally {
      running = false;
    }
  };
  void tick();
  const t = setInterval(tick, ms);
  return () => clearInterval(t);
}

const stops = [
  every("withdrawals_sent", SEND_EVERY_MS, () => withdrawals.processApproved()),
  every("withdrawals_reconciled", RECONCILE_EVERY_MS, async () => {
    const r = await withdrawals.reconcile();
    await withdrawals.checkLatency();
    return r.settled + r.failed + r.escalated > 0 ? r : 0;
  }),
  every("custody", CUSTODY_EVERY_MS, async () => {
    const r = await custody.tickAll();
    return Object.values(r).some((a) => a && a.action !== "none") ? r : 0;
  }),
];
const webhook = process.env.ALERT_WEBHOOK_URL;
if (webhook) stops.push(every("alerts_delivered", 30_000, () => deliverAlerts(db, webhook)));
else log("alert_webhook_missing", { note: "set ALERT_WEBHOOK_URL; until then read alerts with: tsx scripts/withdrawals-admin.ts alerts" });
log("withdrawal_worker_started", { mode: cfg.mode, network: cfg.network, rails: enabledRails });

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    for (const s of stops) s();
    await db.close();
    process.exit(0);
  });
}
