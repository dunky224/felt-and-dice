import pg from "pg";
import { migrate, PgDatabase } from "../src/db/index.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const db = new PgDatabase(new pg.Pool({ connectionString: url }));
const applied = await migrate(db);
for (const f of applied) console.log(`applied ${f}`);
if (applied.length === 0) console.log("up to date");
await db.close();
