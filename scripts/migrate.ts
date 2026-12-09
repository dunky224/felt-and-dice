import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const dir = join(import.meta.dirname, "..", "db", "migrations");
const client = new pg.Client({ connectionString: url });
await client.connect();
for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
  await client.query(readFileSync(join(dir, file), "utf8"));
  console.log(`applied ${file}`);
}
await client.end();
