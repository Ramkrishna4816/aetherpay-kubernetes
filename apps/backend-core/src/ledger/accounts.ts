import type { Currency } from "../domain/paymentIntent.js";

export const accountingAccounts = {
  escrow: "Assets:GatewayEscrow",
  merchant: "Liabilities:MerchantPayable",
  fees: "Revenue:PlatformFees",
} as const;

export const isAccountingCurrency = (value: unknown): value is Currency =>
  value === "USD" || value === "EUR" || value === "GBP" || value === "INR";

export const accountInCurrency = (id: string, currency: Currency): string => {
  if (currency === "USD") return id;
  return Object.values(accountingAccounts).some(account => account === id) ? `${id}:${currency}` : id;
};
