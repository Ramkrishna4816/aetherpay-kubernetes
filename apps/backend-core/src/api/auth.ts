import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import type { Pool, PoolClient } from "pg";

export type DashboardRole = "merchant_admin" | "system_admin" | "demo";
export type ApiScope = "payments:read" | "payments:write";
export type Principal =
  | { kind: "session"; merchantId: string; role: DashboardRole; username: string; expiresAt: Date }
  | { kind: "api_key"; merchantId: string; scope: ApiScope };

const passwordVersion = "scrypt-v1";
const scryptOptions = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const passwordKey = (password: string, salt: Buffer) => new Promise<Buffer>((resolve, reject) => {
  scrypt(password, salt, 64, scryptOptions, (error, key) => {
    if (error) reject(error);
    else resolve(key);
  });
});
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const newToken = (prefix: string) => prefix + randomBytes(32).toString("base64url");
const userNamePattern = /^[a-z0-9][a-z0-9_.-]{2,79}$/;
export const sandboxPrefix = "sandbox_";
const merchantPattern = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const dummyPasswordHash = Buffer.alloc(64);
const dummySalt = Buffer.alloc(16);

export const validApiScope = (value: unknown): value is ApiScope =>
  value === "payments:read" || value === "payments:write";

export async function provisionDashboardUser(pool: Pool, username: string, merchantId: string, role: DashboardRole, password: string) {
  if (!userNamePattern.test(username) || !merchantPattern.test(merchantId) || password.length < 16 || password.length > 256) {
    throw new Error("Provide valid account and merchant identifiers and a password of 16–256 characters.");
  }
  if (role !== "merchant_admin" && role !== "system_admin") throw new Error("Invalid dashboard role.");
  if (merchantId.startsWith(sandboxPrefix)) throw new Error("This merchant prefix is reserved for demo sandboxes.");
  const salt = randomBytes(16);
  const hash = await passwordKey(password, salt);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO dashboard_users(username,merchant_id,role,password_hash) VALUES ($1,$2,$3,$4)
       ON CONFLICT (username) DO UPDATE SET merchant_id=EXCLUDED.merchant_id, role=EXCLUDED.role, password_hash=EXCLUDED.password_hash`,
      [username, merchantId, role, `${passwordVersion}:${salt.toString("hex")}:${hash.toString("hex")}`]
    );
    await client.query("DELETE FROM dashboard_sessions WHERE username=$1", [username]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** Password sign-in stays impossible for this account because its stored value is not a hash. */
export async function createSandboxSession(client: PoolClient, merchantId: string, expiresAt: Date) {
  const username = merchantId.replace(sandboxPrefix, "guest_");
  const token = newToken("aps_");
  await client.query(
    "INSERT INTO dashboard_users(username,merchant_id,role,password_hash) VALUES ($1,$2,'demo','disabled')", [username, merchantId]
  );
  await client.query("INSERT INTO dashboard_sessions(token_hash,username,expires_at) VALUES ($1,$2,$3)", [tokenHash(token), username, expiresAt]);
  return { token, username, merchantId, role: "demo" as const, expiresAt };
}

export function makeAuthService(pool: Pool) {
  return {
    async login(username: unknown, password: unknown) {
      if (typeof username !== "string" || !userNamePattern.test(username) ||
          typeof password !== "string" || password.length < 1 || password.length > 256) return null;
      const result = await pool.query<{ username: string; merchant_id: string; role: DashboardRole; password_hash: string }>(
        "SELECT username,merchant_id,role,password_hash FROM dashboard_users WHERE username=$1", [username]
      );
      const user = result.rows[0];
      const [version, salt, digest] = user?.password_hash.split(":") ?? [];
      const validRecord = version === passwordVersion && /^[a-f0-9]{32}$/.test(salt ?? "") && /^[a-f0-9]{128}$/.test(digest ?? "");
      const derived = await passwordKey(password, validRecord ? Buffer.from(salt!, "hex") : dummySalt);
      const expected = validRecord ? Buffer.from(digest!, "hex") : dummyPasswordHash;
      if (!timingSafeEqual(derived, expected) || !validRecord || !user) return null;

      const token = newToken("aps_");
      const expiresAt = new Date(Date.now() + 8 * 60 * 60 * 1000);
      const session = await pool.query(
        `WITH account AS (
           SELECT username FROM dashboard_users WHERE username=$2 AND password_hash=$4 FOR SHARE
         ), expired AS (
           DELETE FROM dashboard_sessions WHERE username=$2 AND expires_at<=NOW()
         )
         INSERT INTO dashboard_sessions(token_hash,username,expires_at)
         SELECT $1,account.username,$3 FROM account`,
        [tokenHash(token), username, expiresAt, user.password_hash]
      );
      if (!session.rowCount) return null;
      return { token, username, merchantId: user.merchant_id, role: user.role, expiresAt };
    },

    async authenticate(token: string): Promise<Principal | null> {
      if (!/^ap[sk]_[A-Za-z0-9_-]{43}$/.test(token)) return null;
      if (token.startsWith("aps_")) {
        const { rows } = await pool.query<{ merchant_id: string; role: DashboardRole; username: string; expires_at: Date }>(
          `SELECT u.merchant_id,u.role,u.username,s.expires_at
           FROM dashboard_sessions s JOIN dashboard_users u USING (username)
           WHERE s.token_hash=$1 AND s.expires_at>NOW()`,
          [tokenHash(token)]
        );
        const row = rows[0];
        return row ? { kind: "session", merchantId: row.merchant_id, role: row.role, username: row.username, expiresAt: row.expires_at } : null;
      }
      const { rows } = await pool.query<{ merchant_id: string; scope: ApiScope }>(
        "SELECT merchant_id,scope FROM merchant_api_keys WHERE token_hash=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>NOW())",
        [tokenHash(token)]
      );
      const row = rows[0];
      return row ? { kind: "api_key", merchantId: row.merchant_id, scope: row.scope } : null;
    },

    async logout(token: string) {
      await pool.query("DELETE FROM dashboard_sessions WHERE token_hash=$1", [tokenHash(token)]);
    },

    async listKeys(merchantId: string) {
      const { rows } = await pool.query(
        `SELECT id,label,scope,created_at AS "createdAt",revoked_at AS "revokedAt",expires_at AS "expiresAt"
         FROM merchant_api_keys WHERE merchant_id=$1 ORDER BY created_at DESC LIMIT 200`,
        [merchantId]
      );
      return rows;
    },

    async createKey(merchantId: string, label: string, scope: ApiScope, expiresAt: Date | null = null) {
      const token = newToken("apk_");
      const { rows } = await pool.query(
        `INSERT INTO merchant_api_keys(id,merchant_id,label,scope,token_hash,expires_at) VALUES ($1,$2,$3,$4,$5,$6)
         RETURNING id,label,scope,created_at AS "createdAt",revoked_at AS "revokedAt",expires_at AS "expiresAt"`,
        [randomUUID(), merchantId, label, scope, tokenHash(token), expiresAt]
      );
      return { ...rows[0], token };
    },

    async revokeKey(merchantId: string, id: string) {
      const result = await pool.query(
        "UPDATE merchant_api_keys SET revoked_at=COALESCE(revoked_at,NOW()) WHERE merchant_id=$1 AND id=$2",
        [merchantId, id]
      );
      return Boolean(result.rowCount);
    },
  };
}
