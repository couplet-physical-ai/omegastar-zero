//! The Google-only sign-in lock at the service hosts and ports of the site.
//! While the lock is on, a browser that has not signed in with Google gets nothing of a service.
//! Its page load is sent to Google sign-in on the main host.
//! Calls that are not page loads, such as native apps and API clients with their own credentials,
//! go on to the service's own sign-in, so they keep working.
//! With the lock off nothing changes.

import type { AppState } from "../../core/index.ts";
import { LOCK_COOKIE, lockDomain, lockedReturn, verifyLockCookie } from "../identity/lock-cookie.ts";
import { readLock } from "../identity/lock.ts";

/// What a request to a service host or port gets.
export type ServiceGate =
  /// On to the service; `cookie` replaces the client's `Cookie` header when `strip` is set (the lock cookie removed).
  /// `anonymous`: no valid lock cookie, so a page the service answers must not reach the caller ([`guardAnswer`]).
  | { kind: "Pass"; strip: boolean; cookie: string | undefined; anonymous: boolean }
  /// This answer, and nothing of the service.
  | { kind: "Answer"; response: Response };

const PASS: ServiceGate = { kind: "Pass", strip: false, cookie: undefined, anonymous: false };

/// `cookie` without the lock cookie; every other cookie stays byte for byte. `undefined` when nothing is left.
export function withoutLockCookie(cookie: string): string | undefined {
  const kept = cookie.split(";").filter((pair) => pair.split("=", 1)[0]?.trim() !== LOCK_COOKIE);
  const text = kept.join(";").replace(/^\s+/, "");
  return text.trim() === "" ? undefined : text;
}

/// Whether a `Cookie` header carries the lock cookie.
function hasLockCookie(cookie: string): boolean {
  return cookie.split(";").some((pair) => pair.split("=", 1)[0]?.trim() === LOCK_COOKIE);
}

/// Whether the request is a browser loading a page, which can follow a redirect to sign in.
export function pageLoad(request: Request): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (request.headers.get("sec-fetch-mode") === "navigate") return true;
  return (request.headers.get("accept") ?? "").includes("text/html");
}

/// The lock at a service host or port; `url` is the https URL the browser asked for.
export async function serviceGate(state: AppState, request: Request, url: string): Promise<ServiceGate> {
  if (!(await readLock(state)).enabled) return PASS;
  const cookie = request.headers.get("cookie");
  const strip = cookie !== null && hasLockCookie(cookie);
  const cleaned = strip ? withoutLockCookie(cookie) : undefined;
  if ((await verifyLockCookie(state, cookie)) !== undefined) return { kind: "Pass", strip, cookie: cleaned, anonymous: false };
  // A meeting guest needs no account: without the lock cookie only a client with a room token may connect.
  if (meetingGuest(url)) return { kind: "Answer", response: new Response(null, { status: 401, headers: { "cache-control": "no-store" } }) };
  if (!pageLoad(request)) return { kind: "Pass", strip, cookie: cleaned, anonymous: true };
  const domain = await lockDomain(state);
  if (domain === undefined) {
    return { kind: "Answer", response: new Response(null, { status: 401, headers: { "cache-control": "no-store" } }) };
  }
  const start = new URL(`https://${domain}/api/auth/google/start`);
  // Only an https page of the site; identity's Google start checks it again.
  const back = url.startsWith("https:") ? await lockedReturn(state, url) : undefined;
  if (back !== undefined) start.searchParams.set("return", back);
  return {
    kind: "Answer",
    response: new Response(null, { status: 302, headers: { location: start.href, "cache-control": "no-store" } }),
  };
}

/// Meetings' chat connections (WebSocket and BOSH) without a room token in the query.
/// Jitsi lets an anonymous guest join through them, so the lock closes them to anyone without the lock cookie.
export function meetingGuest(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  let path = parsed.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // A broken escape stays as written.
  }
  path = path.replace(/\/+$/, "");
  if (!/(?:^|\/)(?:xmpp-websocket|http-bind)$/i.test(path)) return false;
  return (parsed.searchParams.get("token") ?? "") === "";
}

/// Content types of a page or of what a page loads: its HTML, styles, scripts, web manifest and icons.
const PAGE_TYPES = [
  /^text\/html\b/,
  /^text\/css\b/,
  /javascript/,
  /^text\/ecmascript\b/,
  /^application\/ecmascript\b/,
  /^application\/manifest\+json\b/,
  /^image\/x-icon\b/,
  /^image\/vnd\.microsoft\.icon\b/,
  /^image\/svg\+xml\b/,
];

/// Paths of a site's icons and web manifest, whatever their content type.
const ICON_PATHS = [/^\/favicon/i, /^\/apple-touch-icon/i, /\.webmanifest$/i];

/// Whether a service's answer at `path` is a page or a page asset.
export function pageAnswer(path: string, contentType: string | null): boolean {
  const type = (contentType ?? "").trim().toLowerCase();
  if (PAGE_TYPES.some((pattern) => pattern.test(type))) return true;
  // A path spelled with escapes, such as /%66avicon.ico, is the same icon.
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    decoded = path;
  }
  return ICON_PATHS.some((pattern) => pattern.test(path) || pattern.test(decoded));
}

/// Guards a service's answer to a caller without a valid lock cookie.
/// A page or page asset, such as the service's own sign-in page, its scripts, styles or icon, becomes a bare 401.
/// A plain text answer keeps its status but loses its text,
/// because such text can name the service.
/// So nothing of the site shows before Google sign-in.
/// JSON answers, WebSockets and other images still reach apps that sign in on their own.
export async function guardAnswer(gate: ServiceGate, path: string, response: Response): Promise<Response> {
  if (gate.kind !== "Pass" || !gate.anonymous) return response;
  const contentType = response.headers.get("content-type");
  // A page or page asset first: an icon path is one even when the service answers it in plain text.
  if (pageAnswer(path, contentType)) {
    await response.body?.cancel().catch(() => undefined);
    return new Response(null, { status: 401, headers: { "cache-control": "no-store" } });
  }
  if (!plainAnswer(contentType)) return response;
  await response.body?.cancel().catch(() => undefined);
  return new Response(null, { status: response.status, headers: { "cache-control": "no-store" } });
}

/// Whether a service's answer is plain text.
function plainAnswer(contentType: string | null): boolean {
  return /^text\/plain\b/.test((contentType ?? "").trim().toLowerCase());
}
