import pg from "pg";
import { getPostgresPoolConfig } from "../infra/dbConfig.js";
import { provisionDashboardUser } from "../api/auth.js";

const [username, merchantId, role = "merchant_admin"] = process.argv.slice(2);
const password = process.env.DASHBOARD_PASSWORD;
if (!username || !merchantId || (role !== "merchant_admin" && role !== "system_admin") || !password) {
  console.error("Set DASHBOARD_PASSWORD and run: provisionDashboard <username> <merchant-id> [merchant_admin|system_admin]");
  process.exit(1);
}
const pool = new pg.Pool(getPostgresPoolConfig());
try {
  await provisionDashboardUser(pool, username, merchantId, role, password);
  console.log("Dashboard account provisioned.");
} catch {
  console.error("Account provisioning failed. Check the arguments, password length and database setup.");
  process.exitCode = 1;
} finally {
  await pool.end();
}
