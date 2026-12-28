import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { signWebhookPayload } from "./signer.js";

export class WebhookEndpointError extends Error {
  constructor() {
    super("Webhook endpoint must be a reachable public HTTPS URL on port 443.");
    this.name = "WebhookEndpointError";
  }
}

const rejectedIpv4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) rejectedIpv4.addSubnet(address, prefix, "ipv4");

const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");
const rejectedIpv6 = new BlockList();
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  rejectedIpv6.addSubnet(address, prefix, "ipv6");
}

export const isPublicWebhookAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 4) return !rejectedIpv4.check(address, "ipv4");
  return family === 6 && globalIpv6.check(address, "ipv6") && !rejectedIpv6.check(address, "ipv6");
};

const isDemoEndpoint = (url: URL) => url.protocol === "http:" && url.hostname === "127.0.0.1" &&
  Number(url.port) >= 1024 && !url.username && !url.password && !url.hash;

export const canonicalDemoEndpoint = (value: string): string => {
  const url = new URL(value);
  if (!isDemoEndpoint(url)) {
    throw new Error("The local webhook endpoint must use HTTP on 127.0.0.1 with an explicit port of 1024 or higher.");
  }
  return url.href;
};

export const demoReceiverPath = "/demo-receiver/";

const parseEndpoint = (value: string, demoEndpoint?: string, receiverOrigin?: string) => {
  const invalid = new WebhookEndpointError();
  if (typeof value !== "string" || value.length > 2048) throw invalid;
  let url: URL;
  try { url = new URL(value); } catch { throw invalid; }
  if (url.href === demoEndpoint && isDemoEndpoint(url)) return { url, demo: true, internal: false };
  if (receiverOrigin && url.origin === receiverOrigin && url.pathname.startsWith(demoReceiverPath) &&
      !url.username && !url.password && !url.search && !url.hash) return { url, demo: false, internal: true };
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash) throw invalid;
  return { url, demo: false, internal: false };
};

const dnsWithin = async (hostname: string, signal: AbortSignal) => {
  let onAbort: () => void = () => undefined;
  try {
    return await Promise.race([
      lookup(hostname, { all: true }),
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
};

const resolveEndpoint = async (value: string, demoEndpoint: string | undefined, signal: AbortSignal, receiverOrigin?: string) => {
  const { url, demo, internal } = parseEndpoint(value, demoEndpoint, receiverOrigin);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (demo) return { url, address: hostname, family: 4 };
  const literalFamily = isIP(hostname);
  if (!internal && !literalFamily && !hostname.replace(/\.$/, "").includes(".")) throw new WebhookEndpointError();
  const addresses = literalFamily ? [{ address: hostname, family: literalFamily }] : await dnsWithin(hostname, signal);
  const first = addresses[0];
  if (!first || !internal && addresses.some(({ address }) => !isPublicWebhookAddress(address))) throw new WebhookEndpointError();
  return { url, ...first };
};

export const validateWebhookEndpoint = async (value: string, demoEndpoint?: string): Promise<string> => {
  try {
    return (await resolveEndpoint(value, demoEndpoint, AbortSignal.timeout(5000))).url.href;
  } catch {
    throw new WebhookEndpointError();
  }
};

export const sendWebhook = async (params: {
  endpoint: string;
  eventId: string;
  body: string;
  secret: string;
  timeoutMs: number;
  demoEndpoint?: string;
  /** Set by the worker only for the built-in receiver. Merchant-supplied URLs never use it. */
  receiverOrigin?: string;
}): Promise<number> => {
  const signal = AbortSignal.timeout(params.timeoutMs);
  const { url, address, family } = await resolveEndpoint(params.endpoint, params.demoEndpoint, signal, params.receiverOrigin);
  const { header } = signWebhookPayload(params.body, params.secret);
  const requestFn = url.protocol === "https:" ? httpsRequest : httpRequest;
  return await new Promise((resolve, reject) => {
    const request = requestFn(url, {
      method: "POST",
      // Keep the original Host and TLS identity, but dial only the validated address.
      lookup: (_host, _options, callback) => callback(null, address, family),
      family,
      agent: false,
      signal,
      ...(url.protocol === "https:" ? { rejectUnauthorized: true } : {}),
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(params.body),
        "X-Aether-Signature": header,
        "X-Aether-Event-Id": params.eventId,
        "User-Agent": "AetherPay-Webhook-Dispatcher/1.2",
      },
    }, response => {
      const status = response.statusCode ?? 0;
      response.destroy();
      resolve(status);
    });
    request.once("error", reject);
    request.end(params.body);
  });
};
