//! The lock cookie proves a Google sign-in to every host of the server's domain.
//! The main origin sets it after a sign-in while the lock is on, and service hosts let a browser in only with it.
//! A server secret signs it (HMAC-SHA256).
//! Turning the lock off makes a new secret, which ends every cookie made before.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

import { z } from "zod";

import { query, settings } from "../../core/index.ts";
import type { AppState, Executor } from "../../core/index.ts";
import { publicUrl } from "./bootstrap.ts";
import { appPath } from "./flows.ts";

/// Name of the lock cookie.
export const LOCK_COOKIE = "omz_lock";

/// Settings key of the secret that signs lock cookies.
export const LOCK_SECRET_SETTING = "access.google_lock_secret";

/// As long as a session: 30 days.
const LOCK_SECONDS = 30 * 24 * 60 * 60;

/// Remembers the secret for a short time, so service hosts do not read the database on every request.
const SECRET_MS = 5000;
let cached: { secret: Buffer; at: number } | undefined;

/// The signing secret, made on first use.
async function secret(state: AppState): Promise<Buffer> {
  const now = Date.now();
  if (cached !== undefined && now - cached.at < SECRET_MS) return cached.secret;
  const sql = state.db().sql;
  let stored = await settings.get(sql, LOCK_SECRET_SETTING, z.string());
  if (stored === undefined) {
    // Two first uses at once must agree: the first insert wins and both read it back.
    const made = JSON.stringify(randomBytes(32).toString("base64url"));
    await query(() =>
      sql.unsafe("INSERT INTO omz.settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING", [
        LOCK_SECRET_SETTING,
        made,
      ]),
    );
    stored = (await settings.get(sql, LOCK_SECRET_SETTING, z.string())) ?? "";
  }
  const value = Buffer.from(stored, "base64url");
  cached = { secret: value, at: now };
  return value;
}

/// Makes a new secret, so every lock cookie made before stops working.
export async function rotateLockSecret(conn: Executor): Promise<void> {
  await settings.set(conn, LOCK_SECRET_SETTING, randomBytes(32).toString("base64url"));
  cached = undefined;
}

function sign(key: Buffer, payload: string): string {
  return createHmac("sha256", key).update(payload, "utf8").digest("base64url");
}

/// The domain the cookie is set for: the server's domain, so its subdomains get it too.
/// It is the live public address, which setup updates when the domain changes, else the configured domain.
/// A server reached by an IP address has none.
export async function lockDomain(state: AppState): Promise<string | undefined> {
  const pub = await publicUrl(state, state.db().sql);
  if (pub === undefined || !URL.canParse(pub)) return undefined;
  const host = new URL(pub).hostname.replace(/^\[(.*)\]$/, "$1");
  return host === "" || isIP(host) !== 0 ? undefined : host;
}

/// The `Set-Cookie` value of a new lock cookie for `user`, or `undefined` without a domain.
export async function issueLockCookie(state: AppState, user: string, now = Date.now()): Promise<string | undefined> {
  const domain = await lockDomain(state);
  if (domain === undefined) return undefined;
  const expires = Math.floor(now / 1000) + LOCK_SECONDS;
  const payload = `v1.${expires}.${Buffer.from(user, "utf8").toString("base64url")}`;
  const value = `${payload}.${sign(await secret(state), payload)}`;
  return `${LOCK_COOKIE}=${value}; Domain=${domain}; Path=/; Max-Age=${LOCK_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

/// The `Set-Cookie` value that removes the lock cookie, or `undefined` without a domain.
export async function clearLockCookie(state: AppState): Promise<string | undefined> {
  const domain = await lockDomain(state);
  if (domain === undefined) return undefined;
  return `${LOCK_COOKIE}=; Domain=${domain}; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

/// The user a valid, unexpired lock cookie in `cookieHeader` was made for, else `undefined`.
export async function verifyLockCookie(state: AppState, cookieHeader: string | null, now = Date.now()): Promise<string | undefined> {
  if (cookieHeader === null || cookieHeader === "") return undefined;
  let value: string | null;
  try {
    value = new Bun.CookieMap(cookieHeader).get(LOCK_COOKIE);
  } catch {
    return undefined;
  }
  if (value === null || value === "") return undefined;
  const parts = value.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return undefined;
  const [, expires, user, mac] = parts as [string, string, string, string];
  if (!/^[0-9]+$/.test(expires) || Number(expires) * 1000 <= now) return undefined;
  const want = Buffer.from(sign(await secret(state), `v1.${expires}.${user}`), "utf8");
  const got = Buffer.from(mac, "utf8");
  if (want.length !== got.length || !timingSafeEqual(want, got)) return undefined;
  return Buffer.from(user, "base64url").toString("utf8");
}

/// `cookieHeader` without the lock cookie, so a service never sees it; `undefined` when nothing is left.
export function stripLockCookie(cookieHeader: string | null): string | undefined {
  if (cookieHeader === null) return undefined;
  const kept = cookieHeader
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair !== "" && pair.split("=", 1)[0]?.trim() !== LOCK_COOKIE);
  return kept.length === 0 ? undefined : kept.join("; ");
}

/// Where a locked sign-in may return: a path in the app, or an https URL on the server's domain or a subdomain.
/// Anything else is dropped, and the sign-in lands on the app.
export async function lockedReturn(state: AppState, raw: string | undefined): Promise<string | undefined> {
  if (raw === undefined) return undefined;
  if (raw.startsWith("/")) {
    try {
      return appPath(raw);
    } catch {
      return undefined;
    }
  }
  const domain = await lockDomain(state);
  if (domain === undefined || !URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return undefined;
  const host = url.hostname.toLowerCase();
  const base = domain.toLowerCase();
  return host === base || host.endsWith(`.${base}`) ? url.href : undefined;
}

/// A locked sign-in's answer, with the lock cookie added when the answer starts a session.
export async function withLockCookie(state: AppState, answer: Response, user: string): Promise<Response> {
  if (!answer.headers.getSetCookie().some((cookie) => cookie.startsWith("omz_session=") && !cookie.startsWith("omz_session=;"))) {
    return answer;
  }
  const cookie = await issueLockCookie(state, user);
  if (cookie !== undefined) answer.headers.append("set-cookie", cookie);
  return answer;
}
