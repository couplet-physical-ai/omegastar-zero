// Move a profile from the server's address to its domain once the domain has a trusted certificate.
// See `contract/profile.md`.

import { isIP } from "node:net";

import type { Profile } from "./file.ts";
import { pinnedClient } from "./tls.ts";

/// The response header that names the server's domain URL once its certificate is active.
export const PUBLIC_URL_HEADER = "x-omz-public-url";
const CHECK_TIMEOUT_MS = 10_000;

/// The host of an `https://` URL, without brackets around an IPv6 address.
export function hostOf(url: string): string | undefined {
  if (!url.startsWith("https://")) return undefined;
  const rest = url.slice("https://".length);
  const authority = rest.split(/[/?#]/)[0] ?? "";
  if (authority.startsWith("[")) {
    return authority.slice(1).split("]")[0];
  }
  return authority.split(":")[0];
}

/// `str::parse::<IpAddr>()`: dotted IPv4 or IPv6 text, without a zone.
function isIpAddr(host: string): boolean {
  return isIP(host) !== 0 && !host.includes("%");
}

function isDnsName(host: string): boolean {
  return (
    host.includes(".") &&
    !isIpAddr(host) &&
    host.split(".").every((label) => label !== "" && /^[A-Za-z0-9-]+$/.test(label))
  );
}

/// Rust's `trim_end_matches('/')` (a linear scan; `/\/+$/` backtracks quadratically on a long run of slashes).
function trimSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0x2f) end -= 1;
  return text.slice(0, end);
}

/// The URL to move `profile` to when the server says `publicUrl`.
/// Only an address URL moves, and only to an `https://` URL with a DNS name; `undefined` otherwise.
export function switchTarget(profile: Profile, publicUrl: string): string | undefined {
  const from = hostOf(profile.url);
  if (from === undefined || !isIpAddr(from)) return undefined;
  const target = trimSlashes(publicUrl.trim());
  const host = hostOf(target);
  return host !== undefined && isDnsName(host) ? target : undefined;
}

/// The profile for the server's domain, without a pinned certificate.
/// It is given when the server named the domain in `PUBLIC_URL_HEADER`,
/// and answers there with a certificate the platform trusts.
/// `undefined` when there is nothing to move, or the domain does not verify yet.
export async function domainSwitch(profile: Profile, publicUrl: string): Promise<Profile | undefined> {
  const target = switchTarget(profile, publicUrl);
  if (target === undefined) return undefined;
  let answer: Response;
  try {
    answer = await pinnedClient(undefined).fetch(`${target}/healthz`, { timeoutMs: CHECK_TIMEOUT_MS });
  } catch {
    return undefined;
  }
  // reqwest's `send()` returns once the head arrived; the body is dropped unread.
  await answer.body?.cancel().catch(() => undefined);
  if (answer.status < 200 || answer.status > 299) return undefined;
  const { fingerprint: _pinned, ...rest } = profile;
  return { ...rest, url: target };
}
