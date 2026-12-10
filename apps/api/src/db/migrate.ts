import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

/**
 * Applies SQL migrations as the DB owner and makes sure the restricted runtime role exists.
 * Safe to run on every boot (idempotent, tracked in schema_migrations).
 */
export async function migrate(opts?: { ownerUrl?: string; appPassword?: string; dir?: string }): Promise<void> {
  const ownerUrl = opts?.ownerUrl ?? process.env.MIGRATION_DATABASE_URL;
  const appPassword = opts?.appPassword ?? process.env.APP_DB_PASSWORD;
  if (!ownerUrl) throw new Error("MIGRATION_DATABASE_URL is required to run migrations");
  if (!appPassword) throw new Error("APP_DB_PASSWORD is required to create/update the app_user role");

  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir = opts?.dir ?? path.join(here, "migrations");

  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    // Role is created (or its password rotated) before migrations so GRANTs inside them work.
    // CREATE ROLE can't take bind params, so build the statement with format(%L) server-side.
    const { rows } = await client.query<{ stmt: string }>(
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user')
         THEN format('ALTER ROLE app_user WITH LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD %L', $1::text)
         ELSE format('CREATE ROLE app_user WITH LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD %L', $1::text)
       END AS stmt`,
      [appPassword],
    );
    await client.query(rows[0]!.stmt);

    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    const applied = new Set((await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await readFile(path.join(dir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        console.log(`[migrate] applied ${file}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
    }
    console.log("[migrate] up to date");
  } finally {
    await client.end();
  }
}

// Allow `node dist/db/migrate.js` / `tsx src/db/migrate.ts`
const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (invokedDirectly) {
  migrate().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
