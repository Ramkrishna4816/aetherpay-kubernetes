ALTER TABLE payment_intents ADD COLUMN merchant_id VARCHAR(80) NOT NULL DEFAULT 'demo';
CREATE INDEX idx_payment_intents_merchant_created ON payment_intents (merchant_id, created_at DESC, id DESC);
ALTER TABLE reconciliation_runs ADD COLUMN merchant_id VARCHAR(80) NOT NULL DEFAULT 'demo';
CREATE INDEX idx_reconciliation_runs_merchant_created ON reconciliation_runs (merchant_id, created_at DESC);

CREATE TABLE payment_operations (
    id VARCHAR(36) PRIMARY KEY,
    merchant_id VARCHAR(80) NOT NULL,
    intent_id VARCHAR(64) REFERENCES payment_intents(id),
    kind VARCHAR(12) NOT NULL CHECK (kind IN ('create', 'confirm', 'challenge', 'capture', 'cancel', 'refund')),
    idempotency_key VARCHAR(255) NOT NULL,
    fingerprint CHAR(64) NOT NULL,
    status VARCHAR(12) NOT NULL CHECK (status IN ('PENDING', 'UNKNOWN', 'COMMITTED', 'COMPLETED', 'FAILED')),
    gateway_result TEXT,
    committed_state TEXT,
    response_json TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (merchant_id, kind, idempotency_key),
    CHECK (status <> 'COMMITTED' OR committed_state IS NOT NULL),
    CHECK (status <> 'COMPLETED' OR response_json IS NOT NULL)
);

CREATE UNIQUE INDEX idx_payment_operations_unresolved_intent ON payment_operations (intent_id)
    WHERE status IN ('PENDING', 'UNKNOWN', 'COMMITTED');
CREATE INDEX idx_payment_operations_intent_created ON payment_operations (merchant_id, intent_id, created_at DESC);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = 'accounts'
               AND column_name = 'created_at' AND data_type = 'timestamp without time zone') THEN
        ALTER TABLE accounts ALTER COLUMN created_at DROP DEFAULT;
        ALTER TABLE accounts ALTER COLUMN created_at TYPE TIMESTAMPTZ USING created_at AT TIME ZONE 'UTC';
        ALTER TABLE accounts ALTER COLUMN created_at SET DEFAULT NOW();
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = 'journal_transactions'
               AND column_name = 'posted_at' AND data_type = 'timestamp without time zone') THEN
        ALTER TABLE journal_transactions ALTER COLUMN posted_at TYPE TIMESTAMPTZ USING posted_at AT TIME ZONE 'UTC';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = 'journal_transactions'::regclass
                   AND conname = 'journal_transactions_intent_id_fkey') THEN
        ALTER TABLE journal_transactions ADD CONSTRAINT journal_transactions_intent_id_fkey
            FOREIGN KEY (intent_id) REFERENCES payment_intents(id);
    END IF;
END;
$$;

ALTER TABLE posting_lines ALTER COLUMN transaction_id SET NOT NULL;
ALTER TABLE posting_lines ALTER COLUMN account_id SET NOT NULL;

INSERT INTO accounts (id, account_type, currency, description)
SELECT account.id || CASE WHEN currency.code = 'USD' THEN '' ELSE ':' || currency.code END,
       account.account_type, currency.code, account.description
FROM (VALUES
    ('Assets:GatewayEscrow', 'ASSET', 'Transit custody account for cleared funds'),
    ('Liabilities:MerchantPayable', 'LIABILITY', 'Payable balance owed to merchant'),
    ('Revenue:PlatformFees', 'REVENUE', 'AetherPay platform processing revenue')
) AS account(id, account_type, description)
CROSS JOIN (VALUES ('USD'), ('EUR'), ('GBP'), ('INR')) AS currency(code)
ON CONFLICT (id) DO NOTHING;

-- Historical postings used the USD account IDs regardless of intent currency.
-- Relink their accounts to the recorded intent currency, retaining each exact amount.
UPDATE posting_lines AS posting
SET account_id = posting.account_id || ':' || intent.currency
FROM journal_transactions AS journal
JOIN payment_intents AS intent ON intent.id = journal.intent_id
WHERE posting.transaction_id = journal.id AND intent.currency <> 'USD'
  AND posting.account_id IN ('Assets:GatewayEscrow', 'Liabilities:MerchantPayable', 'Revenue:PlatformFees');

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM journal_transactions AS journal
        JOIN payment_intents AS intent ON intent.id = journal.intent_id
        LEFT JOIN posting_lines AS posting ON posting.transaction_id = journal.id
        LEFT JOIN accounts AS account ON account.id = posting.account_id
        GROUP BY journal.id
        HAVING COUNT(posting.id) < 2
           OR SUM(CASE WHEN posting.direction = 'DEBIT' THEN posting.amount ELSE -posting.amount END) <> 0
           OR BOOL_OR(account.currency <> intent.currency)
    ) THEN
        RAISE EXCEPTION 'Historical ledger contains an incomplete, unbalanced or mixed-currency journal';
    END IF;
END;
$$;

ALTER TABLE journal_transactions ADD COLUMN created_xid xid8 NOT NULL DEFAULT pg_current_xact_id();

-- Keep the validation queries bound to the migration schema. Put temporary
-- relations after it so a runtime connection cannot shadow a ledger table.
SELECT set_config('search_path', format('%I, pg_catalog, pg_temp', current_schema()), true);

CREATE FUNCTION reject_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'The ledger is append-only' USING ERRCODE = '23000';
END;
$$;

CREATE TRIGGER journal_no_mutations BEFORE UPDATE OR DELETE OR TRUNCATE ON journal_transactions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
CREATE TRIGGER posting_no_mutations BEFORE UPDATE OR DELETE OR TRUNCATE ON posting_lines
    FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();

CREATE FUNCTION validate_posting_insert() RETURNS trigger LANGUAGE plpgsql
SET search_path FROM CURRENT AS $$
DECLARE
    journal_xid xid8;
    journal_row_xid xid;
    journal_currency VARCHAR(3);
    account_currency VARCHAR(3);
BEGIN
    SELECT journal.created_xid, journal.xmin, intent.currency INTO journal_xid, journal_row_xid, journal_currency
    FROM journal_transactions AS journal JOIN payment_intents AS intent ON intent.id = journal.intent_id
    WHERE journal.id = NEW.transaction_id;
    SELECT currency INTO account_currency FROM accounts WHERE id = NEW.account_id;

    -- A logical restore can bring an older created_xid into a new cluster.
    -- The system row version also has to belong to this transaction.
    IF journal_xid IS DISTINCT FROM pg_current_xact_id()
       OR journal_row_xid IS DISTINCT FROM pg_current_xact_id()::xid THEN
        RAISE EXCEPTION 'Postings must be inserted in the same transaction as their journal' USING ERRCODE = '23514';
    END IF;
    IF journal_currency IS DISTINCT FROM account_currency THEN
        RAISE EXCEPTION 'Posting account currency must match the payment currency' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER posting_valid_insert BEFORE INSERT ON posting_lines
    FOR EACH ROW EXECUTE FUNCTION validate_posting_insert();

CREATE FUNCTION validate_journal_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.created_xid IS DISTINCT FROM pg_current_xact_id() THEN
        RAISE EXCEPTION 'Journal creation transaction is generated by PostgreSQL' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER journal_valid_identity BEFORE INSERT ON journal_transactions
    FOR EACH ROW EXECUTE FUNCTION validate_journal_identity();

CREATE FUNCTION validate_journal_balance() RETURNS trigger LANGUAGE plpgsql
SET search_path FROM CURRENT AS $$
DECLARE
    posting_count BIGINT;
    net NUMERIC;
BEGIN
    SELECT COUNT(*), COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount ELSE -amount END), 0)
      INTO posting_count, net
      FROM posting_lines WHERE transaction_id = NEW.id;
    IF posting_count < 2 OR net <> 0 THEN
        RAISE EXCEPTION 'Journal requires at least two postings with equal debits and credits' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER journal_balanced AFTER INSERT ON journal_transactions
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_journal_balance();

CREATE FUNCTION prevent_account_currency_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.currency IS DISTINCT FROM OLD.currency THEN
        RAISE EXCEPTION 'Account currency is immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER account_currency_immutable BEFORE UPDATE OF currency ON accounts
    FOR EACH ROW EXECUTE FUNCTION prevent_account_currency_change();

CREATE FUNCTION prevent_payment_identity_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.amount, NEW.currency, NEW.merchant_id) IS DISTINCT FROM (OLD.amount, OLD.currency, OLD.merchant_id) THEN
        RAISE EXCEPTION 'Payment amount, currency and ownership are immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER payment_identity_immutable BEFORE UPDATE OF amount, currency, merchant_id ON payment_intents
    FOR EACH ROW EXECUTE FUNCTION prevent_payment_identity_change();
