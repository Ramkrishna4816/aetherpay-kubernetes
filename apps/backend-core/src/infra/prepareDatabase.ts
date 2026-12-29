import { pathToFileURL } from "node:url";
import pg from "pg";
import { initDatabase } from "./initDb.js";

/**
 * Prepare a managed PostgreSQL database before each release: create the limited application role,
 * then migrate as the owner. Self-hosted stacks do the first part with deploy/postgres/10-application-role.sh.
 */
export async function prepareDatabase(env: NodeJS.ProcessEnv = process.env, options = "") {
  const parse = (name: string) => {
    try { return new URL(env[name] ?? ""); } catch { throw new Error(`${name} must be a PostgreSQL URL.`); }
  };
  const owner = parse("MIGRATION_DATABASE_URL");
  const app = parse("DATABASE_URL");
  const role = decodeURIComponent(app.username);
  const password = decodeURIComponent(app.password);
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(role) || role === decodeURIComponent(owner.username)) {
    throw new Error("DATABASE_URL must use its own application role, not the database owner.");
  }
  if (password.length < 20 || password === decodeURIComponent(owner.password)) {
    throw new Error("The application role needs its own password of at least 20 characters.");
  }
  if (owner.host !== app.host || owner.pathname !== app.pathname) throw new Error("Both URLs must name the same database.");
  const maxWal = env.POSTGRES_MAX_WAL_MB;
  if (maxWal && !(Number.isInteger(Number(maxWal)) && Number(maxWal) >= 64 && Number(maxWal) <= 16_384)) {
    throw new Error("POSTGRES_MAX_WAL_MB must be an integer from 64 to 16384.");
  }

  const pool = new pg.Pool({ connectionString: owner.href, max: 2, connectionTimeoutMillis: 10_000, options });
  try {
    const name = pg.escapeIdentifier(role);
    const { rows: [place] } = await pool.query<{ schema: string }>("SELECT current_schema() AS schema");
    const schema = pg.escapeIdentifier(place!.schema);
    const { rowCount } = await pool.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role]);
    // Setting the password on every release is what makes rotating it a one-step change.
    await pool.query(`${rowCount ? "ALTER" : "CREATE"} ROLE ${name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD ${pg.escapeLiteral(password)}`)
      .catch(() => { throw new Error("The application role could not be saved."); });
    await pool.query(`REVOKE CREATE ON SCHEMA ${schema} FROM PUBLIC`);
    await pool.query(`GRANT USAGE ON SCHEMA ${schema} TO ${name}`);
    await initDatabase(pool);
    await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${name}`);
    await pool.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${name}`);
    await pool.query(`REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM ${name}`);
    if (maxWal) {
      // The default of 1 GB is larger than a small hosted volume.
      await pool.query(`ALTER SYSTEM SET max_wal_size='${Number(maxWal)}MB'`);
      await pool.query("ALTER SYSTEM SET min_wal_size='32MB'");
      await pool.query("SELECT pg_reload_conf()");
    }
  } finally {
    await pool.end();
  }

  // Prove that the running application will be able to sign in and read.
  const client = new pg.Client({ connectionString: app.href, connectionTimeoutMillis: 10_000, options });
  try {
    await client.connect();
    await client.query("SELECT 1 FROM payment_intents LIMIT 1");
  } finally {
    await client.end();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  prepareDatabase().then(() => console.log("Database role and migrations are ready."), (error) => {
    console.error("Database preparation failed.", error instanceof Error ? error.message : "Unknown error");
    process.exitCode = 1;
  });
}
