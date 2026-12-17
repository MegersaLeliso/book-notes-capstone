/**
 * Apply schema.sql to the database configured in .env.
 *
 *   npm run db:setup
 *
 * Uses the same PG_* settings as index.js, so there is no interactive
 * password prompt. schema.sql is safe to re-run: it only creates what is
 * missing and only seeds an empty table.
 */
require("dotenv").config({ quiet: true });

const fs = require("fs");
const path = require("path");
const { Client } = require("pg");

async function main() {
  const client = new Client({
    host: process.env.PG_HOST || "localhost",
    port: Number(process.env.PG_PORT) || 5432,
    database: process.env.PG_DATABASE || "book_notes",
    user: process.env.PG_USER || "postgres",
    password: process.env.PG_PASSWORD,
    connectionTimeoutMillis: 5000,
  });

  const sql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");

  try {
    await client.connect();
    // A simple query (no $1 parameters) may contain several statements.
    await client.query(sql);
    const { rows } = await client.query(
      "SELECT id, title, rating, to_char(date_read, 'YYYY-MM-DD') AS date_read FROM books ORDER BY id"
    );
    console.log(`schema.sql applied to "${client.database}". ${rows.length} book(s) in the table:`);
    console.table(rows);
  } catch (err) {
    const hints = {
      "28P01": "Wrong password: check PG_PASSWORD in .env.",
      "3D000": `Database "${client.database}" doesn't exist yet. Create it first (see README).`,
      ECONNREFUSED: "PostgreSQL isn't running, or PG_HOST / PG_PORT in .env are wrong.",
    };
    console.error(`Setup failed: ${err.code ? err.code + ": " : ""}${err.message}`);
    if (hints[err.code]) console.error(`Hint: ${hints[err.code]}`);
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => {});
  }
}

main();
