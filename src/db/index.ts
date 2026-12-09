/**
 * Minimal database seam. Production uses node-postgres; tests use PGlite
 * (Postgres compiled to WASM, in-process) so the money layer's real SQL,
 * triggers and constraints run without a database server.
 *
 * Money values cross this seam as strings (cast `::text` in SQL, pass
 * bigint params as strings) so neither driver ever turns them into floats.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Pool } from "pg";

export interface QueryResult<R> {
  rows: R[];
}

export interface Db {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<R>>;
}

export interface Database extends Db {
  /** Run `fn` in one transaction. Rolls back if it throws. */
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  /** Run a multi-statement SQL script (migrations). */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export class PgDatabase implements Database {
  constructor(private readonly pool: Pool) {}

  async query<R>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
    const r = await this.pool.query(sql, params);
    return { rows: r.rows as R[] };
  }

  async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const tx: Db = {
        query: async <R>(sql: string, params: unknown[] = []) => ({ rows: (await client.query(sql, params)).rows as R[] }),
      };
      const out = await fn(tx);
      await client.query("COMMIT");
      return out;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}

/** Structural type for the parts of PGlite we use, so production code never imports it. */
export interface PGliteLike {
  query<R>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
  exec(sql: string): Promise<unknown>;
  transaction<T>(fn: (tx: { query<R>(sql: string, params?: unknown[]): Promise<{ rows: R[] }> }) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export class PGliteDatabase implements Database {
  constructor(private readonly pg: PGliteLike) {}

  async query<R>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
    const r = await this.pg.query<R>(sql, params);
    return { rows: r.rows };
  }

  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    return this.pg.transaction((t) =>
      fn({ query: async <R>(sql: string, params: unknown[] = []) => ({ rows: (await t.query<R>(sql, params)).rows }) }),
    );
  }

  async exec(sql: string): Promise<void> {
    await this.pg.exec(sql);
  }

  close(): Promise<void> {
    return this.pg.close();
  }
}

export const MIGRATIONS_DIR = join(import.meta.dirname, "..", "..", "db", "migrations");

/**
 * Apply every `*.sql` migration in name order that has not been applied yet,
 * recording each in `schema_migrations`. Each file runs in its own transaction.
 */
export async function migrate(db: Database, opts: { dir?: string; only?: (file: string) => boolean } = {}): Promise<string[]> {
  const dir = opts.dir ?? MIGRATIONS_DIR;
  await db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const done = new Set((await db.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
  const applied: string[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(file) || (opts.only && !opts.only(file))) continue;
    const sql = readFileSync(join(dir, file), "utf8");
    await db.exec(`BEGIN;\n${sql}\nINSERT INTO schema_migrations (name) VALUES ('${file.replace(/'/g, "''")}');\nCOMMIT;`);
    applied.push(file);
  }
  return applied;
}
