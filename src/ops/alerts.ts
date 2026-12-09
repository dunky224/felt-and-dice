/** Operational alerts: one open alert per dedupe key. A pager/webhook reads open alerts. */
import type { Db } from "../db/index.js";

export type Severity = "info" | "warning" | "critical";

export async function raiseAlert(db: Db, a: { kind: string; key: string; severity: Severity; message: string; detail?: Record<string, unknown> }): Promise<boolean> {
  const r = await db.query<{ id: string }>(
    `INSERT INTO ops_alerts (kind, dedupe_key, severity, message, detail) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (dedupe_key) WHERE resolved_at IS NULL DO NOTHING RETURNING id::text AS id`,
    [a.kind, a.key, a.severity, a.message, JSON.stringify(a.detail ?? {})],
  );
  return r.rows.length > 0;
}

export async function resolveAlert(db: Db, key: string): Promise<void> {
  await db.query("UPDATE ops_alerts SET resolved_at = now() WHERE dedupe_key = $1 AND resolved_at IS NULL", [key]);
}

export async function openAlerts(db: Db): Promise<{ kind: string; key: string; severity: Severity; message: string; createdAt: string }[]> {
  const r = await db.query<{ kind: string; dedupe_key: string; severity: Severity; message: string; created_at: string | Date }>(
    "SELECT kind, dedupe_key, severity, message, created_at FROM ops_alerts WHERE resolved_at IS NULL ORDER BY created_at",
  );
  return r.rows.map((x) => ({ kind: x.kind, key: x.dedupe_key, severity: x.severity, message: x.message, createdAt: new Date(x.created_at).toISOString() }));
}

/**
 * Deliver alerts not yet notified to a webhook (Slack- and Discord-compatible: {"text", "content"}).
 * Marks each delivered alert so it is sent once; a failed POST is retried on the next call.
 */
export async function deliverAlerts(db: Db, webhookUrl: string, fetchImpl: typeof fetch = fetch): Promise<number> {
  const r = await db.query<{ id: string; severity: Severity; message: string; dedupe_key: string }>(
    "SELECT id::text AS id, severity, message, dedupe_key FROM ops_alerts WHERE notified_at IS NULL AND resolved_at IS NULL ORDER BY id LIMIT 20",
  );
  let sent = 0;
  for (const a of r.rows) {
    const text = `[${a.severity.toUpperCase()}] ${a.message} (${a.dedupe_key})`;
    const res = await fetchImpl(webhookUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text }) });
    if (!res.ok) throw new Error(`alert webhook HTTP ${res.status}`);
    await db.query("UPDATE ops_alerts SET notified_at = now() WHERE id = $1", [a.id]);
    sent++;
  }
  return sent;
}
