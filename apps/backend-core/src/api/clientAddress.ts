import type { Request } from "express";
import { BlockList, isIP } from "node:net";

const unmapped = (address: string) => /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)?.[1] ?? address.split("%")[0]!;

/** Match proxy addresses against an explicit list of networks. */
export function parseTrustedProxies(value: string): (address: string | undefined) => boolean {
  const networks = new BlockList();
  for (const entry of value.split(",").map((item) => item.trim()).filter(Boolean)) {
    const [address = "", size, extra] = entry.split("/");
    const family = isIP(address);
    const bits = family === 4 ? 32 : 128;
    const prefix = size === undefined ? bits : /^\d{1,3}$/.test(size) ? Number(size) : NaN;
    // A very wide network would let ordinary visitors act as a trusted proxy.
    const widest = family === 4 ? 8 : 7;
    if (!family || extra !== undefined || !(prefix >= widest && prefix <= bits)) {
      throw new Error("TRUSTED_PROXIES must list IP addresses or networks no wider than /8 (IPv4) or /7 (IPv6).");
    }
    networks.addSubnet(address, prefix, family === 4 ? "ipv4" : "ipv6");
  }
  return (address) => {
    const plain = unmapped(address ?? "");
    const family = isIP(plain);
    return family !== 0 && networks.check(plain, family === 4 ? "ipv4" : "ipv6");
  };
}

export interface ClientAddressOptions {
  readonly trustedProxy?: ((address: string | undefined) => boolean) | undefined;
  /** A header that the platform's proxy overwrites with the visitor's address. */
  readonly header?: "x-real-ip" | undefined;
  readonly warn?: (reason: string, peer: string) => void;
}

/**
 * Find the visitor's address. Forwarding headers count only when the directly connected peer is a
 * trusted proxy. Anything else falls back to the peer, so a problem makes limits stricter, never looser.
 */
export function makeClientAddress({ trustedProxy, header, warn }: ClientAddressOptions) {
  let warned = false;
  return (req: Request): string => {
    const peer = req.socket.remoteAddress ?? "unknown";
    // Express has already walked X-Forwarded-For from the right, using the same trust rule.
    if (!header) return req.ip && isIP(unmapped(req.ip)) ? req.ip : peer;
    const trusted = trustedProxy?.(peer) ?? false;
    const value = req.headers[header];
    // Node joins repeated headers with a comma, so two values are never a valid address.
    if (trusted && typeof value === "string" && isIP(value.trim())) return value.trim();
    if (!warned && value !== undefined) {
      warned = true;
      warn?.(trusted ? "invalid_header" : "untrusted_peer", peer);
    }
    return peer;
  };
}
