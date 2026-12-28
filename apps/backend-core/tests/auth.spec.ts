import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { makeAuthService, provisionDashboardUser } from "../src/api/auth.js";

describe("credential storage and verification", () => {
  it("provisions a salted hash, rejects an incorrect password, and stores only the session digest", async () => {
    const password = "test-only-passphrase-for-authentication";
    const provision = vi.fn().mockResolvedValue({});
    const release = vi.fn();
    const query = vi.fn();
    const pool = { connect: vi.fn().mockResolvedValue({ query: provision, release }), query } as unknown as Pool;
    await provisionDashboardUser(pool, "local_user", "merchant_a", "merchant_admin", password);
    const [, [username, merchantId, role, passwordHash]] = provision.mock.calls[1]!;
    expect(passwordHash).toMatch(/^scrypt-v1:[a-f0-9]{32}:[a-f0-9]{128}$/);
    expect(passwordHash).not.toContain(password);
    expect(release).toHaveBeenCalledOnce();

    const account = { username, merchant_id: merchantId, role, password_hash: passwordHash };
    query.mockResolvedValueOnce({ rows: [account] });
    const auth = makeAuthService(pool);
    expect(await auth.login(username, "incorrect password")).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);

    query.mockResolvedValueOnce({ rows: [account] }).mockResolvedValueOnce({ rowCount: 1 });
    const session = await auth.login(username, password);
    expect(session?.merchantId).toBe("merchant_a");
    expect(session?.role).toBe("merchant_admin");
    expect(session?.token).toMatch(/^aps_[A-Za-z0-9_-]{43}$/);
    const parameters = query.mock.calls[2]?.[1];
    expect(parameters[0]).toBe(createHash("sha256").update(session!.token).digest("hex"));
    expect(parameters).not.toContain(session?.token);
  }, 15_000);

  it("stores an API key digest and scopes lookup and revocation", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: "fixture-id", label: "Read integration", scope: "payments:read" }] })
      .mockResolvedValueOnce({ rows: [{ merchant_id: "merchant_a", scope: "payments:read" }] })
      .mockResolvedValueOnce({ rowCount: 0 });
    const auth = makeAuthService({ query } as unknown as Pool);
    const key = await auth.createKey("merchant_a", "Read integration", "payments:read");
    expect(key.token).toMatch(/^apk_[A-Za-z0-9_-]{43}$/);
    const digest = createHash("sha256").update(key.token).digest("hex");
    expect(query.mock.calls[0]?.[1]).toEqual([expect.any(String), "merchant_a", "Read integration", "payments:read", digest, null]);
    expect(await auth.authenticate(key.token)).toEqual({ kind: "api_key", merchantId: "merchant_a", scope: "payments:read" });
    expect(query.mock.calls[1]?.[1]).toEqual([digest]);
    expect(await auth.revokeKey("another_merchant", "fixture-id")).toBe(false);
    expect(query.mock.calls[2]?.[1]).toEqual(["another_merchant", "fixture-id"]);
  });
});
