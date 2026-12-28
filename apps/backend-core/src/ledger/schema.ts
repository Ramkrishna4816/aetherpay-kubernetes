import { Generated } from "kysely";

export interface AccountsTable {
  id: string;
  account_type: "ASSET" | "LIABILITY" | "EQUITY" | "REVENUE" | "EXPENSE";
  currency: string;
  description: string;
  created_at: Generated<Date>;
}

export interface JournalTransactionsTable {
  id: string;
  intent_id: string;
  description: string;
  posted_at: Date;
}

export interface PostingLinesTable {
  id: Generated<number>;
  transaction_id: string;
  account_id: string;
  direction: "DEBIT" | "CREDIT";
  amount: string; // Stored as a string to prevent JS floating-point truncation in transit!
}

export interface PaymentEventsTable {
  id: string;
  intent_id: string;
  event_type: string;
  payload_json: string;
  created_at: Date;
  published_at: Date | null;
}

export interface PaymentIntentsTable {
  id: string;
  merchant_id: Generated<string>;
  amount: string;
  currency: "USD" | "EUR" | "GBP" | "INR";
  status: string;
  state_json: string;
  created_at: Date;
  updated_at: Date;
}

export interface ReconciliationRunsTable {
  run_id: string;
  merchant_id: Generated<string>;
  processed_count: number;
  matched_count: number;
  discrepancy_count: number;
  total_settled_volume: string;
  net_variance: string;
  created_at: Date;
}

export interface ReconciliationDiscrepanciesTable {
  id: Generated<number>;
  run_id: string;
  intent_id: string;
  reason: string;
  expected_gross: string;
  actual_gross: string;
  delta_gross: string;
  fee_variance: string;
  details: string;
  created_at: Date;
}

export interface DatabaseSchema {
  payment_intents: PaymentIntentsTable;
  payment_operations: PaymentOperationsTable;
  payment_events: PaymentEventsTable;
  webhook_endpoints: WebhookEndpointsTable;
  webhook_deliveries: WebhookDeliveriesTable;
  reconciliation_runs: ReconciliationRunsTable;
  reconciliation_discrepancies: ReconciliationDiscrepanciesTable;
  accounts: AccountsTable;
  journal_transactions: JournalTransactionsTable;
  posting_lines: PostingLinesTable;
}

export interface PaymentOperationsTable {
  id: string;
  merchant_id: string;
  intent_id: string | null;
  kind: "create" | "confirm" | "challenge" | "capture" | "cancel" | "refund";
  idempotency_key: string;
  fingerprint: string;
  status: "PENDING" | "UNKNOWN" | "COMMITTED" | "COMPLETED" | "FAILED";
  gateway_result: string | null;
  committed_state: string | null;
  response_json: string | null;
  request_json: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface WebhookEndpointsTable {
  id: string; merchant_id: string; endpoint_url: string; secret: string; active: boolean; created_at: Date;
}
export interface WebhookDeliveriesTable {
  id: Generated<number>; event_id: string; endpoint_id: string; status: string; attempts: number;
  last_status_code: number | null; last_error: string | null; delivered_at: Date | null; updated_at: Date;
}
