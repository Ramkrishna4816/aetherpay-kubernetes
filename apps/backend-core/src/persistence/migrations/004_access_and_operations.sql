CREATE TABLE dashboard_users (
    username VARCHAR(80) PRIMARY KEY,
    merchant_id VARCHAR(80) NOT NULL,
    role VARCHAR(24) NOT NULL CHECK (role IN ('merchant_admin', 'system_admin')),
    password_hash TEXT NOT NULL
);

CREATE TABLE dashboard_sessions (
    token_hash TEXT PRIMARY KEY,
    username VARCHAR(80) NOT NULL REFERENCES dashboard_users(username) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX dashboard_sessions_expiry ON dashboard_sessions(expires_at);

CREATE TABLE merchant_api_keys (
    id UUID PRIMARY KEY,
    merchant_id VARCHAR(80) NOT NULL,
    label VARCHAR(80) NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    scope VARCHAR(24) NOT NULL CHECK (scope IN ('payments:read', 'payments:write')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at TIMESTAMPTZ
);
CREATE INDEX merchant_api_keys_merchant ON merchant_api_keys(merchant_id, created_at DESC);

ALTER TABLE reconciliation_runs ADD COLUMN currency VARCHAR(3)
    CHECK (currency IN ('USD', 'EUR', 'GBP', 'INR'));
ALTER TABLE reconciliation_runs ADD COLUMN window_start TIMESTAMPTZ;
ALTER TABLE reconciliation_runs ADD COLUMN window_end TIMESTAMPTZ;
ALTER TABLE reconciliation_runs ALTER COLUMN total_settled_volume TYPE NUMERIC(24, 0);
ALTER TABLE reconciliation_runs ALTER COLUMN net_variance TYPE NUMERIC(24, 0);
ALTER TABLE reconciliation_discrepancies ADD COLUMN currency VARCHAR(3)
    CHECK (currency IN ('USD', 'EUR', 'GBP', 'INR'));
ALTER TABLE reconciliation_discrepancies ALTER COLUMN expected_gross TYPE NUMERIC(24, 0);
ALTER TABLE reconciliation_discrepancies ALTER COLUMN actual_gross TYPE NUMERIC(24, 0);
ALTER TABLE reconciliation_discrepancies ALTER COLUMN delta_gross TYPE NUMERIC(24, 0);
ALTER TABLE reconciliation_discrepancies ALTER COLUMN fee_variance TYPE NUMERIC(24, 0);
ALTER TABLE reconciliation_runs ADD CONSTRAINT reconciliation_window CHECK (
    (window_start IS NULL AND window_end IS NULL) OR
    (window_start IS NOT NULL AND window_end IS NOT NULL AND window_start < window_end)
);

CREATE TABLE gateway_execution_logs (
    operation_id VARCHAR(80) PRIMARY KEY,
    merchant_id VARCHAR(80) NOT NULL,
    intent_id VARCHAR(64) NOT NULL REFERENCES payment_intents(id),
    operation VARCHAR(24) NOT NULL,
    outcome VARCHAR(32) NOT NULL,
    trace JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX gateway_execution_logs_merchant ON gateway_execution_logs(merchant_id, created_at DESC);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aether_app') THEN
        REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM aether_app;
    END IF;
END;
$$;
