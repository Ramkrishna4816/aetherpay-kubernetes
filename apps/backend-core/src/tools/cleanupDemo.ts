import { parseArgs } from "node:util";
import pg from "pg";
import { cleanupSandboxes } from "../demo/cleanup.js";

const usage = "Usage: cleanupDemo [--older-than-days 7] [--confirm]. Without --confirm nothing is deleted.";
let pool: pg.Pool | undefined;
try {
  const { values } = parseArgs({ options: { "older-than-days": { type: "string", default: "7" }, confirm: { type: "boolean", default: false } } });
  const connectionString = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!connectionString) throw new Error("Set MIGRATION_DATABASE_URL to the database owner's connection.");
  pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000 });
  const result = await cleanupSandboxes(pool, { retentionDays: Number(values["older-than-days"]), confirm: values.confirm });
  console.log(JSON.stringify(result));
  if (!result.applied) console.log(`Nothing was deleted. ${result.sandboxes} expired sandboxes qualify. Add --confirm to delete them permanently.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Cleanup failed.", usage);
  process.exitCode = 1;
} finally {
  await pool?.end();
}
