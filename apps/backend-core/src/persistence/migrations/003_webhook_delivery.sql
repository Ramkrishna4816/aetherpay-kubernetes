ALTER TABLE webhook_deliveries
  ADD COLUMN attempt_in_cycle INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN lease_token UUID,
  ADD COLUMN lease_until TIMESTAMPTZ;

-- The original tables were optional. Preserve existing records and map old statuses.
UPDATE webhook_deliveries SET status = CASE lower(status)
  WHEN 'delivered' THEN 'delivered'
  WHEN 'succeeded' THEN 'delivered'
  WHEN 'dead_letter' THEN 'dead_letter'
  WHEN 'failed' THEN 'dead_letter'
  ELSE 'pending'
END, attempt_in_cycle = attempts;

ALTER TABLE webhook_deliveries
  ADD CONSTRAINT webhook_delivery_status CHECK (status IN ('pending', 'sending', 'delivered', 'dead_letter')),
  ADD CONSTRAINT webhook_delivery_lease CHECK (
    (status = 'sending' AND lease_token IS NOT NULL AND lease_until IS NOT NULL)
    OR (status <> 'sending' AND lease_token IS NULL AND lease_until IS NULL)
  ),
  ADD CONSTRAINT webhook_delivery_attempt_counts CHECK (attempts >= attempt_in_cycle AND attempt_in_cycle >= 0);

CREATE TABLE webhook_delivery_attempts (
  delivery_id BIGINT NOT NULL REFERENCES webhook_deliveries(id) ON DELETE RESTRICT,
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  http_status INTEGER,
  outcome TEXT,
  PRIMARY KEY (delivery_id, attempt_number)
);

CREATE TABLE webhook_worker_heartbeats (
  task TEXT PRIMARY KEY CHECK (task IN ('publisher', 'delivery')),
  checked_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_webhook_endpoint_merchant ON webhook_endpoints (merchant_id, created_at DESC);
CREATE INDEX idx_webhook_delivery_endpoint ON webhook_deliveries (endpoint_id, id DESC);
CREATE INDEX idx_webhook_delivery_due ON webhook_deliveries (next_attempt_at, id) WHERE status = 'pending';
CREATE INDEX idx_webhook_delivery_lease ON webhook_deliveries (lease_until, id) WHERE status = 'sending';
