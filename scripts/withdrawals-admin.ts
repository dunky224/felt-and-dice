/**
 * Operator tool for withdrawals, custody and KYC tiers. Every change records the operator name.
 *   queue [status]                               list withdrawals (default pending_review)
 *   show <id>
 *   approve <id> <operator>
 *   reject <id> <operator> <reason…>
 *   resolve-sent <id> <operator> <txid> <networkFee>   an unknown send was found on chain
 *   resolve-not-sent <id> <operator>                   confirmed it never left: refund the player
 *   alerts                                       open ops alerts
 *   custody-resolve <transferId> <txid> <fee> | custody-resolve <transferId> not_sent
 *   kyc <playerRef> <tier 0-3> <operator>
 */
import pg from "pg";
import { loadConfig, loadSecrets } from "../src/config.js";
import { PgDatabase } from "../src/db/index.js";
import { openAlerts } from "../src/ops/alerts.js";
import { buildPayouts } from "../src/wallet/payout-setup.js";
import type { WithdrawalStatus } from "../src/wallet/withdrawals.js";

const cfg = loadConfig();
const secrets = loadSecrets(cfg);
const db = new PgDatabase(new pg.Pool({ connectionString: secrets.databaseUrl }));
const { withdrawals, custody } = buildPayouts(db, cfg, secrets);
const [cmd, ...args] = process.argv.slice(2);
const need = (n: number, usage: string) => {
  if (args.length < n) throw new Error(`usage: ${usage}`);
};
const print = (x: unknown) => console.log(JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));

try {
  switch (cmd) {
    case "queue": print(await withdrawals.queue((args[0] ?? "pending_review") as WithdrawalStatus)); break;
    case "show": need(1, "show <id>"); print(await withdrawals.get(args[0]!)); break;
    case "approve": need(2, "approve <id> <operator>"); print(await withdrawals.approve(args[0]!, args[1]!)); break;
    case "reject": need(3, "reject <id> <operator> <reason>"); print(await withdrawals.reject(args[0]!, args[1]!, args.slice(2).join(" "))); break;
    case "resolve-sent":
      need(4, "resolve-sent <id> <operator> <txid> <networkFee>");
      if (!/^\d+$/.test(args[3]!)) throw new Error("networkFee must be minor units");
      print(await withdrawals.resolveSent(args[0]!, args[1]!, args[2]!, BigInt(args[3]!)));
      break;
    case "resolve-not-sent": need(2, "resolve-not-sent <id> <operator>"); print(await withdrawals.resolveNotSent(args[0]!, args[1]!)); break;
    case "alerts": print(await openAlerts(db)); break;
    case "custody-resolve":
      need(2, "custody-resolve <transferId> <txid> <fee> | <transferId> not_sent");
      if (args[1] === "not_sent") await custody.resolve(args[0]!, "not_sent");
      else {
        need(3, "custody-resolve <transferId> <txid> <fee>");
        if (!/^\d+$/.test(args[2]!)) throw new Error("fee must be minor units");
        await custody.resolve(args[0]!, { txid: args[1]!, networkFee: BigInt(args[2]!) });
      }
      print({ ok: true });
      break;
    case "kyc": {
      need(3, "kyc <playerRef> <tier> <operator>");
      const tier = Number(args[1]);
      if (!Number.isInteger(tier) || tier < 0 || tier > 3) throw new Error("tier must be 0-3");
      await db.query(
        `INSERT INTO player_kyc (player_ref, tier, verified_by) VALUES ($1, $2, $3)
         ON CONFLICT (player_ref) DO UPDATE SET tier = EXCLUDED.tier, verified_by = EXCLUDED.verified_by, updated_at = now()`,
        [args[0], tier, args[2]],
      );
      print({ playerRef: args[0], tier });
      break;
    }
    default:
      console.error("commands: queue, show, approve, reject, resolve-sent, resolve-not-sent, alerts, custody-resolve, kyc");
      process.exitCode = 1;
  }
} finally {
  await db.close();
}
