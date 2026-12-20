/**
 * The URL and address policy (docmodel `netpolicy`) applied to strings, `URL`s and resolved socket addresses.
 * Every fetch hop goes through [`check`] and [`publicAddr`].
 */

import { isIP } from "node:net";

import ipaddr from "ipaddr.js";

import { netpolicy } from "../../../lib/docmodel/index.ts";
import { asciiLower } from "./html.ts";

/** A URL the policy accepts: lower-case scheme and host, port 80 or 443, no userinfo, no fragment. */
export class SafeUrl {
  constructor(
    readonly url: URL,
    readonly host: string,
    readonly port: number,
    /** `scheme://host[:port]/path?query` exactly as checked */
    readonly key: string,
  ) {}

  /** The host without a leading `www.`. */
  domain(): string {
    return this.host.startsWith("www.") ? this.host.slice(4) : this.host;
  }
}

/** A resolved answer (`std::net::SocketAddr`): the address as text, an IPv6 zone id after `%`, and the port. */
export interface SocketAddr {
  ip: string;
  port: number;
}

/**
 * The URL when the policy accepts it, surrounding whitespace ignored, scheme and host case-folded.
 * Hosts at or under a `blocked` name are refused.
 */
export function check(raw: string, blocked: readonly string[]): SafeUrl | null {
  const lowered = lowerHead(raw.trim());
  const parts = netpolicy.checkUrl(lowered, blocked);
  if (parts === undefined) return null;
  return build(lowered, parts);
}

/** `raw` resolved against `base`, then checked; `//host/x` takes https. */
export function resolve(raw: string, base: URL, blocked: readonly string[]): SafeUrl | null {
  const t = raw.trim();
  if (t === "" || Buffer.byteLength(t) > netpolicy.MAX_URL) return null;
  const joined = t.startsWith("//") ? URL.parse(`https://${t.slice(2)}`) : URL.parse(t, base.href);
  return joined === null ? null : check(joined.href, blocked);
}

/**
 * Returns whether a fetch may connect to `addr`. IPv6 zone IDs are not public because `netpolicy` rejects them.
 */
export function publicAddr(addr: SocketAddr): boolean {
  return netpolicy.isPublicIp(addr.ip);
}

/** A parsed address: `value` is the big-endian `u32` (IPv4) or `u128` (IPv6). */
export interface ParsedIp {
  v6: boolean;
  value: bigint;
  /** An IPv6 zone id (`%…`) was given */
  zoned: boolean;
  zone: string;
}

/** `IpAddr` parsing of an IPv4 dotted quad or an IPv6 address (with an optional `%zone`); `null` otherwise. */
export function parseIp(text: string): ParsedIp | null {
  const pct = text.indexOf("%");
  const address = pct < 0 ? text : text.slice(0, pct);
  const zone = pct < 0 ? "" : text.slice(pct + 1);
  const family = isIP(address);
  if (family === 0 || (family === 4 && pct >= 0)) return null;
  // The URL parser writes an IPv6 address in plain hex (`::1.2.3.4` is `::102:304`), which ipaddr.js reads exactly.
  const plain = family === 4 ? address : URL.parse(`http://[${address}]/`)?.hostname.slice(1, -1);
  if (plain === undefined) return null;
  const value = ipaddr.parse(plain).toByteArray().reduce((n, b) => (n << 8n) | BigInt(b), 0n);
  return { v6: family === 6, value, zoned: zone !== "" && zone !== "0", zone };
}

// The policy wants a lower-case scheme and host; the path and query keep their case.
function lowerHead(s: string): string {
  const scheme = s.indexOf("://");
  const start = scheme < 0 ? 0 : scheme + 3;
  const at = s.slice(start).search(/[/?#]/);
  const end = at < 0 ? s.length : start + at;
  return asciiLower(s.slice(0, end)) + s.slice(end);
}

function portOrKnownDefault(url: URL): number | null {
  if (url.port !== "") return Number(url.port);
  if (url.protocol === "https:") return 443;
  if (url.protocol === "http:") return 80;
  return null;
}

/** Exported for tests: the checked parts rebuilt into a `SafeUrl`, when a URL parser sees the same origin. */
export function build(s: string, parts: netpolicy.UrlParts): SafeUrl | null {
  // `checkUrl` accepts ASCII only, so its offsets are bytes and characters alike.
  const host = s.slice(parts.hostStart, parts.hostEnd);
  const rest = s.slice(parts.restStart, parts.restEnd);
  const scheme = parts.scheme === netpolicy.Scheme.Https ? "https" : "http";
  const port = parts.port === netpolicy.Scheme.defaultPort(parts.scheme) ? "" : `:${parts.port}`;
  const slash = rest.startsWith("/") ? "" : "/";
  const key = `${scheme}://${host}${port}${slash}${rest}`;
  const url = URL.parse(key);
  const same = url !== null && url.hostname === host && portOrKnownDefault(url) === parts.port;
  return same ? new SafeUrl(url, host, parts.port, key) : null;
}
