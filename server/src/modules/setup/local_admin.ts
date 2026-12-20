//! Local root access (`contract/server-api.md`): root on the server machine calls the API with a token
//! only root can read, over the loopback, and acts as an admin recorded as `local_root`.

import { isIPv6 } from "node:net";
import { createHash } from "node:crypto";
import { join } from "node:path";

import {
  Actor,
  OmzError,
  parseIpAddr,
} from "../../core/index.ts";
import { randomHex, readText, writePrivate } from "./files.ts";

/// Name of the file in `data_dir` holding the local admin token, mode 0600, replaced on every daemon start.
export const LOCAL_ADMIN_FILE = "local-admin.token";
/// The `Authorization` scheme of the local admin token: `Authorization: Local <token>`.
export const SCHEME = "Local ";

/// Where the token of the server with `dataDir` lives.
export function tokenPath(dataDir: string): string {
  return join(dataDir, LOCAL_ADMIN_FILE);
}

/// Writes a new random token, so a token read before this start stops working.
export function rotate(dataDir: string): void {
  const token = randomHex(32);
  writePrivate(tokenPath(dataDir), token);
}

/// The current token, as a client running as root reads it.
export function read(dataDir: string): string {
  return readText(tokenPath(dataDir)).trim();
}

/// The address of the connection a request came over.
export interface Peer {
  address: string;
  port: number;
}

/// `IpAddr::is_loopback`: `127.0.0.0/8`, or exactly `::1` (an IPv4-mapped `::ffff:127.0.0.1` is not).
export function isLoopback(address: string): boolean {
  const ip = parseIpAddr(address);
  if (ip === null) return false;
  if (isIPv6(ip)) return ip === "::1";
  return ip.startsWith("127.");
}

/// `HeaderValue::to_str`: only visible ASCII and tabs.
function headerText(value: string): string | undefined {
  return /^[\t\x20-\x7e]*$/.test(value) ? value : undefined;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/// The actor for a request with `Authorization: Local …`: `undefined` without that scheme,
/// `Actor.localRoot()` for the current token from a loopback peer; throws `unauthorized` otherwise.
export function actor(dataDir: string, headers: Headers, peer: Peer | undefined): Actor | undefined {
  const raw = headers.get("authorization");
  const value = raw === null ? undefined : headerText(raw);
  if (value === undefined || !value.startsWith(SCHEME)) return undefined;
  const presented = value.slice(SCHEME.length);
  const loopback = peer !== undefined && isLoopback(peer.address);
  let matches = false;
  try {
    const expected = read(dataDir);
    matches = expected !== "" && sha256(expected) === sha256(presented.trim());
  } catch {
    matches = false;
  }
  if (loopback && matches) return Actor.localRoot();
  throw OmzError.unauthorized();
}
