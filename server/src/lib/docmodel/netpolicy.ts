/**
 * The link preview fetch policy: which URLs a link preview or the image proxy may fetch, and which resolved
 * addresses a fetch may connect to. Every redirect hop checks both.
 *
 * Addresses go through `node:net` BlockLists and URLs through the WHATWG URL parser (`urls.readUrl`); the rules
 * around them only refuse.
 */
import { BlockList, isIP } from "node:net";
import { readUrl } from "./urls.ts";

/** The longest URL the policy accepts. */
export const MAX_URL = 2048;
/** The longest host name (RFC 1035). */
export const MAX_HOST = 253;
/** The longest label of a host name. */
export const MAX_LABEL = 63;

// IP addresses

/** A BlockList of one address family, from `network/bits` blocks. */
function blockList(family: "ipv4" | "ipv6", blocks: readonly string[]): BlockList {
  const list = new BlockList();
  for (const block of blocks) {
    const [network, bits] = block.split("/");
    list.addSubnet(network!, Number(bits), family);
  }
  return list;
}

/**
 * Blocked IPv4 networks. They need a list of their own: a BlockList holding IPv6 rules also checks every IPv4
 * address against them (as `::ffff:a.b.c.d`, inside `::/3`), so it would block every IPv4 address.
 */
const V4_BLOCKED = blockList("ipv4", [
  "0.0.0.0/8", // this network
  "10.0.0.0/8",
  "100.64.0.0/10", // CGNAT
  "127.0.0.0/8", // loopback
  "169.254.0.0/16", // link-local and cloud metadata
  "172.16.0.0/12",
  "192.0.0.0/24", // IETF protocol assignments
  "192.0.2.0/24", // documentation
  "192.88.99.0/24", // 6to4 relay
  "192.168.0.0/16",
  "198.18.0.0/15", // benchmarking
  "198.51.100.0/24", // documentation
  "203.0.113.0/24", // documentation
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved
]);

/**
 * Blocked IPv6 networks. Addresses outside `2000::/3` are refused, including loopback, unspecified, IPv4-mapped
 * and compatible, NAT64, ULA, link-local, multicast and unassigned ranges. Blocks inside it without ordinary hosts
 * are refused too.
 */
const V6_BLOCKED = blockList("ipv6", [
  "::/3",
  "4000::/2",
  "8000::/1",
  "2001::/23", // IETF, Teredo among it
  "2001:db8::/32", // documentation
  "2002::/16", // 6to4
  "3ffe::/16", // the returned 6bone
  "3fff::/20", // documentation
]);

/** True only for an IPv4 address a fetch may connect to. `a` is a big-endian `u32`. */
export function isPublicV4(a: number): boolean {
  const v = a >>> 0;
  return !V4_BLOCKED.check(`${v >>> 24}.${(v >>> 16) & 0xff}.${(v >>> 8) & 0xff}.${v & 0xff}`, "ipv4");
}

/**
 * True only for an IPv6 address a fetch may connect to (`a` is a big-endian `u128`). Addresses outside `2000::/3`
 * are refused, including loopback, unspecified, IPv4-mapped, NAT64, ULA, link-local, multicast and unassigned ranges.
 */
export function isPublicV6(a: bigint): boolean {
  const hex = BigInt.asUintN(128, a).toString(16).padStart(32, "0");
  return !V6_BLOCKED.check(hex.replace(/(.{4})(?!$)/gu, "$1:"), "ipv6");
}

/**
 * True only for text returned by a resolver that is a public IPv4 dotted quad or IPv6 address. Other text is refused.
 * `BlockList` treats `127.1` as allowed and returns unblocked for text it cannot parse. Zone ids such as
 * `fe80::1%eth0` are also refused because they name a link-local interface and `BlockList` does not block them.
 */
export function isPublicIp(ip: string): boolean {
  if (ip.includes("%")) return false;
  switch (isIP(ip)) {
    case 4:
      return !V4_BLOCKED.check(ip, "ipv4");
    case 6:
      return !V6_BLOCKED.check(ip, "ipv6");
    default:
      return false;
  }
}

// URLs

/** Printable ASCII except `\`: no control byte, space, DEL or non-ASCII byte. */
const URL_TEXT = /^[\x21-\x5b\x5d-\x7e]*$/u;

/** A host label: lower-case letters, digits, `-` and `_`, 1 to `MAX_LABEL` bytes, with alphanumeric ends. */
const LABEL = `[a-z0-9](?:[a-z0-9_-]{0,${MAX_LABEL - 2}}[a-z0-9])?`;

/** A dotted name of two labels or more. */
const NAME = new RegExp(`^(?:${LABEL}\\.)+${LABEL}$`, "u");

/** The scheme of an accepted URL. */
export type Scheme = "Http" | "Https";
export const Scheme = {
  /** `http://` */
  Http: "Http",
  /** `https://` */
  Https: "Https",
  /** The port a URL of this scheme reaches when it names none. */
  defaultPort(s: Scheme): number {
    return s === "Http" ? 80 : 443;
  },
} as const;

/** The port as written after the host: nothing (the scheme's port), `:80` or `:443`. */
function port(written: string, urlScheme: Scheme): number | undefined {
  if (written === "") return Scheme.defaultPort(urlScheme);
  if (written === ":80") return 80;
  if (written === ":443") return 443;
  return undefined;
}

/**
 * `localhost` and the local-network suffixes (RFC 6761, 6762, ICANN's `.internal`), private-use suffixes,
 * `.arpa` (which holds `home.arpa`, RFC 8375) and reserved top-level names (RFC 2606, 7686).
 */
const BLOCKED_NAMES = [
  "localhost",
  "local",
  "localdomain",
  "internal",
  "intranet",
  "private",
  "corp",
  "home",
  "lan",
  "arpa",
  "test",
  "example",
  "invalid",
  "onion",
];

const decoder = new TextDecoder();

/** The host is `name` or ends with `.name`. */
function under(host: string, name: string | Uint8Array): boolean {
  const n = typeof name === "string" ? name : decoder.decode(name);
  return host === n || host.endsWith(`.${n}`);
}

/**
 * An accepted URL's parts as byte offsets: the host is `hostStart..hostEnd`, the path and query
 * `restStart..restEnd`. The fragment is left out.
 */
export interface UrlParts {
  /** The URL's scheme. */
  scheme: Scheme;
  /** Where the host starts. */
  hostStart: number;
  /** Where the host ends. */
  hostEnd: number;
  /** The host's last dot, so its last label is `lastDot + 1..hostEnd`. */
  lastDot: number;
  /** 80 or 443. */
  port: number;
  /** Where the path and query start. */
  restStart: number;
  /** Where the path and query end: the first `#`, else the end. */
  restEnd: number;
}

/**
 * Accepts lower-case `http` and `https` on ports 80 or 443, with at most `MAX_URL` bytes of ASCII.
 * Refuses control bytes, spaces, backslashes and userinfo. Requires a lowercase dotted host name.
 * The host cannot be an IP literal or a blocked name.
 *
 * Match the WHATWG parser using `readUrl`.
 * Require lower-case `http://` or `https://`, with the host and port matching parsed values.
 * Noncanonical ports are refused, including `:080`, `:0443` and an empty port.
 * Malformed IPv4 numbers and bad IDNs are refused too.
 *
 * `blocked` adds names refused by the deployment too. A name blocks itself and every host under it.
 */
export function checkUrl(
  s: string | Uint8Array,
  blocked: readonly (string | Uint8Array)[],
): UrlParts | undefined {
  // A text's UTF-16 length is at most its UTF-8 length; past `URL_TEXT` the two are equal.
  if (s.length > MAX_URL) return undefined;
  const text = typeof s === "string" ? s : decoder.decode(s);
  if (!URL_TEXT.test(text)) return undefined;
  const read = readUrl(text);
  if (read === undefined || read.hostStart !== read.start || !text.startsWith(read.url.protocol)) return undefined;
  const urlScheme = read.url.protocol === "https:" ? Scheme.Https : read.url.protocol === "http:" ? Scheme.Http : undefined;
  if (urlScheme === undefined) return undefined;
  const urlPort = port(text.slice(read.hostEnd, read.end), urlScheme);
  if (urlPort === undefined) return undefined;
  const host = text.slice(read.hostStart, read.hostEnd);
  if (host.length > MAX_HOST || !NAME.test(host) || isIP(host) !== 0) return undefined;
  if (BLOCKED_NAMES.some((name) => under(host, name)) || blocked.some((name) => under(host, name))) return undefined;
  const fragment = text.indexOf("#", read.end);
  return {
    scheme: urlScheme,
    hostStart: read.hostStart,
    hostEnd: read.hostEnd,
    lastDot: read.hostStart + host.lastIndexOf("."),
    port: urlPort,
    restStart: read.end,
    restEnd: fragment < 0 ? text.length : fragment,
  };
}
