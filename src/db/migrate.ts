import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client, Pool } from "pg";

const DIR = join(import.meta.dirname, "..", "..", "db", "migrations");

/** Applies each db/migrations/*.sql file once, in name order, and remembers which ones ran. Safe to call on every start. */
export async function migrate(db: Pool | Client, log: (m: string) => void = () => {}): Promise<string[]> {
  await db.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  const done = new Set((await db.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name as string));
  const applied: string[] = [];
  for (const file of readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(file)) continue;
    await db.query("BEGIN");
    try {
      // A database created by an older version of this script already has the tables; 001 is re-runnable.
      await db.query(readFileSync(join(DIR, file), "utf8"));
      await db.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
      await db.query("COMMIT");
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    }
    applied.push(file);
    log(`applied ${file}`);
  }
  return applied;
}
