-- Keep the validated request with its operation so an authorized user can resume
-- unresolved work after the original client lost its idempotency key.
ALTER TABLE payment_operations ADD COLUMN request_json TEXT;

ALTER TABLE merchant_api_keys ADD COLUMN expires_at TIMESTAMPTZ;

ALTER TABLE dashboard_users DROP CONSTRAINT dashboard_users_role_check;
ALTER TABLE dashboard_users ADD CONSTRAINT dashboard_users_role_check
    CHECK (role IN ('merchant_admin', 'system_admin', 'demo'));

-- Each anonymous visitor receives an isolated, expiring merchant.
CREATE TABLE demo_sandboxes (
    merchant_id VARCHAR(80) PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    closed_at TIMESTAMPTZ
);
CREATE INDEX demo_sandboxes_created ON demo_sandboxes(created_at);
CREATE INDEX demo_sandboxes_open_expiry ON demo_sandboxes(expires_at) WHERE closed_at IS NULL;
