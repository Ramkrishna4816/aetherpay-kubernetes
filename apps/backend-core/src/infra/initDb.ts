import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { getPostgresPoolConfig } from "./dbConfig.js";

const migrationLockId = 493180821;

const migrationDirectory = async (): Promise<URL> => {
  const compiled = new URL("../persistence/migrations/", import.meta.url);
  try {
    await readdir(compiled);
    return compiled;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return new URL("../../src/persistence/migrations/", import.meta.url);
  }
};

export const initDatabase = async (pool: pg.Pool): Promise<void> => {
  const directory = await migrationDirectory();
  const migrations = (await readdir(directory)).filter(name => /^\d{3}_[a-z_]+\.sql$/.test(name)).sort();
  if (migrations.length === 0) throw new Error("No database migrations found");
  if (new Set(migrations.map(name => name.slice(0, 3))).size !== migrations.length) {
    throw new Error("Duplicate migration versions");
  }

  const client = await pool.connect();
  let locked = false;
  let reusable = true;
  try {
    await client.query("SELECT pg_advisory_lock($1)", [migrationLockId]);
    locked = true;
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(3) PRIMARY KEY,
        name TEXT NOT NULL,
        checksum CHAR(64) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const applied = await client.query<{ version: string; name: string; checksum: string }>(
      "SELECT version, name, checksum FROM schema_migrations"
    );
    const appliedByVersion = new Map(applied.rows.map(row => [row.version, row]));
    for (const row of applied.rows) {
      if (!migrations.includes(row.name)) throw new Error(`Unknown applied migration: ${row.name}`);
    }
    for (const name of migrations) {
      const source = (await readFile(new URL(name, directory), "utf8")).replaceAll("\r\n", "\n");
      const version = name.slice(0, 3);
      const checksum = createHash("sha256").update(source).digest("hex");
      const previous = appliedByVersion.get(version);
      if (previous) {
        if (previous.name !== name || previous.checksum !== checksum) {
          throw new Error(`Applied migration differs from ${name}`);
        }
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(source);
        await client.query("INSERT INTO schema_migrations(version, name, checksum) VALUES ($1, $2, $3)", [version, name, checksum]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => { reusable = false; });
        throw error;
      }
    }
  } finally {
    if (locked && reusable) {
      await client.query("SELECT pg_advisory_unlock($1)", [migrationLockId]).catch(() => { reusable = false; });
    }
    client.release(!reusable);
  }
};

const migrate = async () => {
  if (process.env.NODE_ENV === "production" && !process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required in production");
  }
  const pool = new pg.Pool(getPostgresPoolConfig());
  try {
    await initDatabase(pool);
    console.log("Database migrations applied");
  } finally {
    await pool.end();
  }
};

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  migrate().catch(error => {
    console.error("Database migration failed", error instanceof Error ? error.message : "Unknown error");
    process.exitCode = 1;
  });
}
