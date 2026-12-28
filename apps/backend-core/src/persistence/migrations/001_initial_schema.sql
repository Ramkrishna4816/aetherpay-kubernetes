CREATE TABLE IF NOT EXISTS payment_intents (
    id VARCHAR(64) PRIMARY KEY,
    amount NUMERIC(20, 0) NOT NULL CHECK (amount > 0),
    currency VARCHAR(3) NOT NULL CHECK (currency IN ('USD', 'EUR', 'GBP', 'INR')),
    status VARCHAR(32) NOT NULL,
    state_json TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
    id VARCHAR(64) PRIMARY KEY,
    account_type VARCHAR(32) NOT NULL,
    currency VARCHAR(3) NOT NULL,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS journal_transactions (
    id VARCHAR(64) PRIMARY KEY,
    intent_id VARCHAR(64) NOT NULL REFERENCES payment_intents(id),
    description TEXT,
    posted_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS posting_lines (
    id BIGSERIAL PRIMARY KEY,
    transaction_id VARCHAR(64) NOT NULL REFERENCES journal_transactions(id) ON DELETE RESTRICT,
    account_id VARCHAR(64) NOT NULL REFERENCES accounts(id),
    direction VARCHAR(6) NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
    amount NUMERIC(20, 0) NOT NULL CHECK (amount > 0),
    UNIQUE (transaction_id, account_id, direction, amount)
);

CREATE INDEX IF NOT EXISTS idx_journal_transactions_intent ON journal_transactions(intent_id);
CREATE INDEX IF NOT EXISTS idx_posting_lines_account ON posting_lines(account_id);


CREATE TABLE IF NOT EXISTS payment_events (
    id VARCHAR(80) PRIMARY KEY,
    intent_id VARCHAR(64) NOT NULL REFERENCES payment_intents(id) ON DELETE CASCADE,
    event_type VARCHAR(64) NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    published_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_payment_events_pending ON payment_events(published_at, created_at);
CREATE INDEX IF NOT EXISTS idx_payment_events_intent ON payment_events(intent_id, created_at);

CREATE INDEX IF NOT EXISTS idx_payment_intents_status_created
  ON payment_intents(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_intents_updated
  ON payment_intents(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_journal_transactions_intent_posted
  ON journal_transactions(intent_id, posted_at DESC);
CREATE INDEX IF NOT EXISTS idx_posting_lines_transaction
  ON posting_lines(transaction_id);
CREATE INDEX IF NOT EXISTS idx_payment_events_unpublished_created
  ON payment_events(created_at, id) WHERE published_at IS NULL;


    CREATE TABLE IF NOT EXISTS reconciliation_runs (
      run_id VARCHAR(80) PRIMARY KEY,
      processed_count INTEGER NOT NULL,
      matched_count INTEGER NOT NULL,
      discrepancy_count INTEGER NOT NULL,
      total_settled_volume NUMERIC(20, 0) NOT NULL,
      net_variance NUMERIC(20, 0) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS reconciliation_discrepancies (
      id BIGSERIAL PRIMARY KEY,
      run_id VARCHAR(80) NOT NULL REFERENCES reconciliation_runs(run_id) ON DELETE CASCADE,
      intent_id VARCHAR(64) NOT NULL,
      reason VARCHAR(40) NOT NULL,
      expected_gross NUMERIC(20, 0) NOT NULL,
      actual_gross NUMERIC(20, 0) NOT NULL,
      delta_gross NUMERIC(20, 0) NOT NULL,
      fee_variance NUMERIC(20, 0) NOT NULL,
      details TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_reconciliation_discrepancies_run
      ON reconciliation_discrepancies(run_id);

-- Optional merchant webhook configuration and delivery audit trail.
CREATE TABLE IF NOT EXISTS webhook_endpoints (
    id VARCHAR(80) PRIMARY KEY,
    merchant_id VARCHAR(80) NOT NULL,
    endpoint_url TEXT NOT NULL,
    secret TEXT NOT NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id BIGSERIAL PRIMARY KEY,
    event_id VARCHAR(80) NOT NULL REFERENCES payment_events(id) ON DELETE CASCADE,
    endpoint_id VARCHAR(80) NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
    status VARCHAR(24) NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_status_code INTEGER NULL,
    last_error TEXT NULL,
    delivered_at TIMESTAMPTZ NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(event_id, endpoint_id)
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status ON webhook_deliveries(status, updated_at);
