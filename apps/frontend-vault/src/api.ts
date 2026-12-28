const apiBase = import.meta.env.VITE_API_BASE_URL;

const sessionKey = "aetherpay.dashboard.session";
export const sessionExpiredEvent = "aetherpay:session-expired";

export interface Session {
  merchantId: string;
  username?: string;
  role?: string;
  expiresAt?: string;
}

export interface LoginResult extends Session { token: string }

export function readToken() {
  return sessionStorage.getItem(sessionKey) ?? "";
}

export function saveToken(token: string) {
  if (token) sessionStorage.setItem(sessionKey, token);
  else sessionStorage.removeItem(sessionKey);
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;

  constructor(message: string, status: number, code: string, requestId: string | null) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

const statusMessages: Record<number, string> = {
  400: "Check the submitted fields and retry.",
  401: "Sign in with valid dashboard credentials.",
  403: "Your credentials do not have access to this operation.",
  404: "This record could not be found.",
  409: "The operation conflicts with an existing record or state.",
  413: "The request is too large.",
  429: "Too many requests. Wait a moment and retry.",
  503: "A service is temporarily unavailable. Try again shortly.",
};

async function request<T>(path: string, init: RequestInit, token: string): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set("Content-Type", "application/json");
  headers.set("Accept", "application/json");
  if (token) headers.set("Authorization", `Bearer ${token}`);

  let response: Response;
  try {
    response = await fetch(`${apiBase}${path}`, { ...init, headers, credentials: "omit", cache: "no-store", redirect: "error" });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new Error("The AetherPay API could not be reached. Check your connection and try again.", { cause: error });
  }
  const requestId = response.headers.get("X-Request-Id");
  if (response.status === 401 && token && token === readToken()) {
    saveToken("");
    window.dispatchEvent(new Event(sessionExpiredEvent));
  }
  if (response.status === 204) return undefined as T;

  const data = response.headers.get("Content-Type")?.includes("application/json")
    ? await response.json().catch(() => undefined)
    : undefined;
  if (!response.ok) {
    const code = typeof data?.code === "string" ? data.code : typeof data?.error === "string" ? data.error : "";
    const safeMessage = typeof data?.message === "string" ? data.message : "";
    const message = response.status < 500 && safeMessage
      ? safeMessage
      : statusMessages[response.status] ?? "The operation could not be completed.";
    throw new ApiError(message, response.status, code, requestId);
  }
  if (data === undefined) throw new ApiError("The API returned an unexpected response.", response.status, "", requestId);
  return data as T;
}

export function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  return request<T>(path, init, readToken());
}

export function logIn(username: string, password: string) {
  return request<LoginResult>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  }, "");
}

export interface DemoStatus { enabled: boolean; hours: number }
export const openDemo = () => request<LoginResult>("/api/demo/session", { method: "POST" }, "");

export const errorMessage = (error: unknown) => error instanceof ApiError && error.requestId
  ? `${error.message} Request ID ${error.requestId}.`
  : error instanceof Error ? error.message : "Request failed.";

export function query(path: string, values: Record<string, string | number>) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== "") params.set(name, String(value));
  }
  return params.size ? `${path}?${params.toString()}` : path;
}

export interface TraceSpan {
  id: string;
  name: string;
  startedAt: number;
  durationMs: number;
  status: "OK" | "ERROR" | "FALLBACK";
}

export interface Payment {
  id: string;
  status: string;
  amount: string;
  currency: string;
  createdAt?: string;
  updatedAt?: string;
  acquirerId?: string;
  gatewayTransactionId?: string;
  gatewayCaptureId?: string;
  gatewayCancellationId?: string;
  authorizedAt?: string;
  capturedAt?: string;
  cancelledAt?: string;
  refundedAt?: string;
  refundedAmount?: string;
  reason?: string;
  trace?: TraceSpan[];
  refunds?: { refundId: string; gatewayRefundId: string; amount: string; createdAt: string }[];
}

export interface PaymentReceipt {
  id: string;
  status: string;
  trace?: TraceSpan[];
  settledByAcquirer?: string;
  gatewayTransactionId?: string;
  refundedAmount?: string;
  remainingRefundableAmount?: string;
}


