//! IP and socket addresses, accepted and printed as Rust's `std::net` does. `node:net` decides what is an
//! address and ipaddr.js prints IPv6 in RFC 5952 form; the glue below only bridges the two.

import ipaddr from "ipaddr.js";
import { isIPv4, isIPv6 } from "node:net";

/// An IP address in the canonical text Rust's `Display` prints: `192.0.2.5`, `::1`, `::ffff:1.2.3.4`.
export type IpAddr = string;

/// A dotted IPv4 tail of an IPv6 address, as in `::1.2.3.4`.
const DOTTED_TAIL = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/;

/// Parses an IPv4 address the way Rust's `Ipv4Addr::from_str` does (no leading zeros in an octet).
export function parseIpv4Addr(text: string): IpAddr | null {
  // `isIPv4` accepts only the canonical dotted form, so the text is already what Rust prints.
  return isIPv4(text) ? text : null;
}

/// Parses an IPv6 address the way Rust's `Ipv6Addr::from_str` does (no zone id).
export function parseIpv6Addr(text: string): IpAddr | null {
  if (!isIPv6(text) || text.includes("%")) return null;
  // ipaddr.js reads `::a.b.c.d` as `::ffff:a.b.c.d`, so the dotted tail becomes two hex groups first.
  const hex = text.replace(DOTTED_TAIL, (_m, a: string, b: string, c: string, d: string) =>
    `${((+a << 8) | +b).toString(16)}:${((+c << 8) | +d).toString(16)}`,
  );
  if (!ipaddr.IPv6.isValid(hex)) return null;
  const addr = ipaddr.IPv6.parse(hex);
  // Rust prints an IPv4-mapped address with its dotted tail.
  if (addr.isIPv4MappedAddress()) return `::ffff:${addr.toIPv4Address().toString()}`;
  return addr.toRFC5952String();
}

/// Parses an IP address the way Rust's `IpAddr::from_str` does and returns its canonical text.
export function parseIpAddr(text: string): IpAddr | null {
  return parseIpv4Addr(text) ?? parseIpv6Addr(text);
}

/// Whether a canonical address is IPv6.
export function isIpv6(ip: IpAddr): boolean {
  return ip.includes(":");
}

/// `a.b.c.d:port`, or `[v6%scope]:port` with an optional scope; the port may carry leading zeros.
const SOCKET_V4 = /^([^:[\]]*):([0-9]+)$/;
const SOCKET_V6 = /^\[([^%\]]*)(?:%([0-9]+))?\]:([0-9]+)$/;

/// A socket address from parsed parts, or `null` when a part is missing or the port or scope is out of range.
function socketAddr(ip: IpAddr | null, port: string | undefined, scope: string): SocketAddr | null {
  const portNumber = Number(port);
  const scopeId = Number(scope);
  if (ip === null || !(portNumber <= 0xffff) || !(scopeId <= 0xffff_ffff)) return null;
  return new SocketAddr(ip, portNumber, scopeId);
}

/// An IP address and a port, like Rust's `SocketAddr`. IPv6 addresses may carry a scope id.
export class SocketAddr {
  constructor(
    readonly ip: IpAddr,
    readonly port: number,
    readonly scopeId = 0,
  ) {}

  /// Parses `a.b.c.d:port` or `[v6]:port` (with an optional `%scope`) as Rust's `SocketAddr::from_str` does.
  static parse(text: string): SocketAddr | null {
    const v4 = SOCKET_V4.exec(text);
    if (v4 !== null) return socketAddr(parseIpv4Addr(v4[1] ?? ""), v4[2], "0");
    const v6 = SOCKET_V6.exec(text);
    return v6 === null ? null : socketAddr(parseIpv6Addr(v6[1] ?? ""), v6[3], v6[2] ?? "0");
  }

  /// The address of `ip` and `port`.
  static of(ip: IpAddr, port: number): SocketAddr {
    return new SocketAddr(ip, port);
  }

  isV6(): boolean {
    return isIpv6(this.ip);
  }

  equals(other: SocketAddr): boolean {
    return this.ip === other.ip && this.port === other.port && this.scopeId === other.scopeId;
  }

  /// Rust's `Display`: `127.0.0.1:9000`, `[::1]:9000`, `[fe80::1%2]:9000`.
  toString(): string {
    if (!this.isV6()) return `${this.ip}:${this.port}`;
    const scope = this.scopeId === 0 ? "" : `%${this.scopeId}`;
    return `[${this.ip}${scope}]:${this.port}`;
  }

  toJSON(): string {
    return this.toString();
  }
}
