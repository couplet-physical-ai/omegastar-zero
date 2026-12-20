//! Session and API key tokens, the session cookie, invite passwords, PKCE and Keycloak token claims.

import { createHash } from "node:crypto";

import { base64url, decodeJwt } from "jose";

import { z } from "zod";

import {
  deserializeJson,
  logger,
  OmzError,
  serde,
  SerdeError,
  uuid,
} from "../../core/index.ts";

const log = logger("omz_identity");

/// Name of the cookie that carries the session token.
export const SESSION_COOKIE = "omz_session";
export const SESSION_PREFIX = "omz_s_";
export const KEY_PREFIX = "omz_k_";
export const SESSION_DAYS = 30;
const SESSION_SECONDS = SESSION_DAYS * 24 * 60 * 60;

/// Where a session token came from. A stale cookie is ignored; a stale bearer token is an error.
export type Source = "Header" | "Cookie";
export const Source = { Header: "Header", Cookie: "Cookie" } as const;

/// Credentials found in request headers, before any lookup.
export type Credential =
  | { kind: "None" }
  | { kind: "Setup" }
  | { kind: "Session"; token: string; source: Source }
  | { kind: "ApiKey"; token: string };

/// `HeaderValue::to_str`: the value when every byte is visible ASCII or a tab, else `undefined`.
/// Bun hands header bytes over as Latin-1 characters, so one character is one byte.
function headerText(value: string | null): string | undefined {
  if (value === null) return undefined;
  return isVisibleAscii(value) ? value : undefined;
}

function isVisibleAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (!((code >= 32 && code < 127) || code === 9)) return false;
  }
  return true;
}

/// Reads `Authorization: Setup …`, `Authorization: Bearer omz_s_…|omz_k_…`, then the session cookie.
/// Bearer tokens of other systems, such as Keycloak's through the `/kc` proxy, are not ours and are skipped.
export function credential(headers: Headers): Credential {
  const authorization = headerText(headers.get("authorization"));
  if (authorization !== undefined) {
    if (authorization.startsWith("Setup ")) return { kind: "Setup" };
    if (authorization.startsWith("Bearer ")) {
      // Only spaces and tabs can surround the token here, which `trim` and Rust's `str::trim` both drop.
      const token = authorization.slice("Bearer ".length).trim();
      if (token.startsWith(SESSION_PREFIX)) return { kind: "Session", token, source: "Header" };
      if (token.startsWith(KEY_PREFIX)) return { kind: "ApiKey", token };
    }
  }
  const token = sessionCookieValue(headers);
  return token === undefined ? { kind: "None" } : { kind: "Session", token, source: "Cookie" };
}

/// The session cookie's value; an empty one counts as none. Bun joins repeated `Cookie` headers with `; `,
/// so one `CookieMap` reads them all, as `get_all(COOKIE)` did in Rust.
function sessionCookieValue(headers: Headers): string | undefined {
  const value = headerText(headers.get("cookie"));
  if (value === undefined) return undefined;
  return new Bun.CookieMap(value).get(SESSION_COOKIE) || undefined;
}

/// The `Set-Cookie` value that stores a session token in the browser for 30 days.
export function sessionCookie(token: string): string {
  const cookie = `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${SESSION_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
  // `HeaderValue::from_str` takes visible ASCII and tabs only.
  if (isVisibleAscii(cookie)) return cookie;
  log.warn("session token is not a valid cookie value", { error: "failed to parse header value" });
  return clearSessionCookie();
}

/// The `Set-Cookie` value that removes the session cookie.
export function clearSessionCookie(): string {
  return "omz_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax";
}

/// `prefix` followed by 32 random bytes in base64url.
export function randomToken(prefix: string): string {
  let bytes: Uint8Array;
  try {
    bytes = crypto.getRandomValues(new Uint8Array(32));
  } catch (error) {
    throw OmzError.domain(
      500,
      "random_failed",
      `cannot read random bytes: ${error instanceof Error ? error.message : String(error)}`,
      "Check the server's entropy source.",
    );
  }
  return `${prefix}${Buffer.from(bytes).toString("base64url")}`;
}

/// What the database stores instead of a token: the SHA-256 of its UTF-8 bytes.
export function hash(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/// The one-time password an invite link carries, derived from its token so that nothing stores it.
export function invitePassword(token: string): string {
  return createHash("sha256").update(`omz-invite-password:${token}`, "utf8").digest("base64url");
}

/// Whether `a` and `b` are equal, in a time that does not depend on where they differ.
export function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  let acc = 0;
  for (let i = 0; i < left.length; i++) acc |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return acc === 0;
}

/// The PKCE S256 challenge of `verifier`.
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

/// Claims the server reads from a Keycloak access token it received directly from Keycloak.
export interface Claims {
  /// The user id, as `Uuid` displays it (lower-case, hyphenated).
  sub: string;
}

/// `#[derive(Deserialize)] struct Claims { sub: Uuid }`.
const ClaimsSchema = serde(z.object({ sub: uuid() }), { name: "Claims" });

function invalid(message: string): OmzError {
  return OmzError.domain(502, "keycloak_error", message, "Check the Keycloak realm and client settings.");
}

/// The claims of a JWT, without checking the signature: only for tokens fetched from Keycloak itself.
/// jose's `decodeJwt` splits and decodes the token, and refuses a payload that is not a UTF-8 JSON object.
/// Core's reader then reads the payload bytes as serde_json did (`Claims`, with `sub` a UUID).
/// It refuses a byte order mark, a second `sub` and a lone surrogate in a key. So did v0.2.5.
export function claims(jwt: string): Claims {
  let payload: Uint8Array;
  try {
    decodeJwt(jwt);
    payload = base64url.decode(jwt.split(".")[1] ?? "");
  } catch (error) {
    throw invalid(`Keycloak returned a malformed token: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return { sub: deserializeJson(payload, ClaimsSchema).sub };
  } catch (error) {
    if (error instanceof SerdeError) throw invalid(`Keycloak token claims are unreadable: ${error.message}`);
    throw error;
  }
}
