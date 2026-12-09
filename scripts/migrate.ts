import pg from "pg";
import { migrate } from "../src/db/migrate.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const client = new pg.Client({ connectionString: url });
await client.connect();
await migrate(client, console.log);
await client.end();
