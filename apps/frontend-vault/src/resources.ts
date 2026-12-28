import { useEffect, useState } from "react";
import { api, errorMessage } from "./api";

export const currencies = ["USD", "EUR", "GBP", "INR"] as const;
const statusNames: Record<string, string> = {
  RequiresPaymentMethod: "Awaiting authorization",
  REQUIRES_PAYMENT_METHOD: "Awaiting authorization",
  RequiresAction: "Action required",
  REQUIRES_ACTION: "Action required",
  PartiallyRefunded: "Partially refunded",
  PARTIALLY_REFUNDED: "Partially refunded",
};
export function statusName(status: string) {
  if (statusNames[status]) return statusNames[status];
  const words = status.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export const numberFormat = new Intl.NumberFormat();
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function dateLabel(value?: string | number | null) {
  if (value == null || !Number.isFinite(new Date(value).getTime())) return "—";
  return dateFormat.format(new Date(value));
}

export function money(amount: string | number, currency: string) {
  const minor = BigInt(amount);
  const abs = minor < 0n ? -minor : minor;
  return `${currency} ${minor < 0n ? "−" : ""}${numberFormat.format(abs / 100n)}.${String(abs % 100n).padStart(2, "0")}`;
}

export function useResource<T>(path: string | null, revision = 0) {
  const key = path === null ? null : `${path}::${revision}`;
  const [result, setResult] = useState<{ key: string; data?: T; error?: string } | null>(null);
  useEffect(() => {
    if (path === null || key === null) return;
    const controller = new AbortController();
    api<T>(path, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setResult({ key, data });
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ key, error: errorMessage(error) });
    });
    return () => controller.abort();
  }, [key, path]);
  return {
    data: key === result?.key ? result.data : undefined,
    error: key === result?.key ? result.error : undefined,
    loading: key !== null && key !== result?.key,
  };
}


