import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { migrate, PGliteDatabase, PgDatabase, type Database } from "../../src/db/index.js";

/** Migrations the money layer needs. The old chip-ledger files are not loaded. */
export const MONEY_MIGRATIONS = (f: string) => f >= "004";

export interface Backend {
  name: string;
  open(): Promise<Database>;
}

const pglite: Backend = {
  name: "pglite",
  async open() {
    const db = new PGliteDatabase(new PGlite());
    await migrate(db, { only: MONEY_MIGRATIONS });
    return db;
  },
};

function postgres(url: string): Backend {
  return {
    name: "postgres",
    async open() {
      const pool = new pg.Pool({ connectionString: url });
      // A clean schema per open, so tests see an empty ledger.
      await pool.query("DROP SCHEMA IF EXISTS vellum_test CASCADE; CREATE SCHEMA vellum_test");
      await pool.end();
      const scoped = new pg.Pool({ connectionString: url, options: "-c search_path=vellum_test" });
      const db = new PgDatabase(scoped);
      await migrate(db, { only: MONEY_MIGRATIONS });
      return db;
    },
  };
}

/** PGlite always; real Postgres as well when TEST_DATABASE_URL is set (CI). */
export const BACKENDS: Backend[] = [pglite, ...(process.env.TEST_DATABASE_URL ? [postgres(process.env.TEST_DATABASE_URL)] : [])];
