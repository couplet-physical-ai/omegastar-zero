//! The Google-only sign-in lock: its setting, the domain rule and the bare answers a locked server gives.
//! Off by default. While it is on, only signed-in people and valid API keys or tokens reach the server.

import { z } from "zod";

import { settings } from "../../core/index.ts";
import type { AppState, Executor } from "../../core/index.ts";

/// Settings key of the lock: `{ "enabled": bool, "domains": [string] }`.
export const LOCK_SETTING = "access.google_lock";

export const LockSchema = z.object({ enabled: z.boolean(), domains: z.array(z.string()) });
export type Lock = z.output<typeof LockSchema>;

const OFF: Lock = { enabled: false, domains: [] };

/// How long a read of the setting is reused; turning the lock on or off clears it at once.
const CACHE_MS = 2000;
/// The last read per application state, so two servers in one process (tests) never share a read.
let cached = new WeakMap<AppState, { lock: Lock; at: number }>();

/// The lock as stored, or off when nothing is stored or the database is not ready yet.
export async function readLock(state: AppState): Promise<Lock> {
  const now = Date.now();
  const hit = cached.get(state);
  if (hit !== undefined && now - hit.at < CACHE_MS) return hit.lock;
  let lock = OFF;
  try {
    lock = (await settings.get(state.db().sql, LOCK_SETTING, LockSchema)) ?? OFF;
  } catch {
    // Before setup there is no database: the lock cannot be on.
    lock = OFF;
  }
  cached.set(state, { lock, at: now });
  return lock;
}

/// Forgets every cached read, after a change or in tests.
export function forgetLock(): void {
  cached = new WeakMap();
}

/// Stores the lock and forgets the cached read.
export async function writeLock(conn: Executor, lock: Lock): Promise<void> {
  const domains = [...new Set(lock.domains.map(normalDomain).filter((domain) => domain !== ""))];
  await settings.set(conn, LOCK_SETTING, { domains, enabled: lock.enabled });
  forgetLock();
}

/// A domain as compared: trimmed, lower case, without a leading `@`.
export function normalDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/^@/, "");
}

/// Whether Google vouches for an email in one of the allowed domains.
/// Google must say it is verified, and its hosted-domain claim `hd` must be the email's own domain:
/// `hd` names the Google Workspace the account belongs to.
/// A Google account that is not part of that Workspace, even with an address in the domain, is refused.
export function allowedEmail(lock: Lock, email: string | undefined, verified: boolean | undefined, hd?: string): boolean {
  if (email === undefined || verified !== true || hd === undefined) return false;
  const at = email.lastIndexOf("@");
  if (at < 1) return false;
  const domain = normalDomain(email.slice(at + 1));
  if (!lock.domains.map(normalDomain).includes(domain)) return false;
  return normalDomain(hd) === domain;
}

/// A bare 401 for API, MCP and CLI calls without a valid key or session: no body, nothing about the server.
export function bareUnauthorized(): Response {
  return new Response(null, { status: 401, headers: { "cache-control": "no-store" } });
}

/// Where a locked server sends a browser that is not signed in: straight on to Google.
export const LOCKED_SIGN_IN = "/api/auth/google/start";

/// The page a sign-in that did not finish shows (a stale or repeated step): no product name, a link to start again.
export function unfinishedPage(status: number): Response {
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
    '<meta name="robots" content="noindex"><title>Sign in</title></head><body>' +
    "<p>This sign-in did not finish.</p>" +
    `<p><a href="${LOCKED_SIGN_IN}">Sign in again</a></p></body></html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

/// The page a refused account sees: no product name, a link back to Google sign-in.
export function refusalPage(): Response {
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
    '<meta name="robots" content="noindex"><title>Access denied</title></head><body>' +
    "<p>This account is not allowed to sign in here.</p>" +
    `<p><a href="${LOCKED_SIGN_IN}">Sign in with another Google account</a></p></body></html>`;
  return new Response(html, {
    status: 403,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
