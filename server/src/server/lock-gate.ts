//! The Google-only sign-in lock at the server's front door.
//! While the lock is on, a caller without a session or key gets nothing of the server on any path: a browser page
//! load is sent to Google sign-in, every other call gets a bare 401 with no body.
//! Only the sign-in round trip stays open.
//!
//! The password manager's apps, which sign in with its own tokens, still reach it.
//! A page or page asset it answers becomes the same bare 401.
//! Keycloak's own pages on the open sign-in paths become a bare page that starts sign-in again, and no open answer
//! carries the server's version. With the lock off this layer does nothing.

import type { Context, MiddlewareHandler } from "hono";

import type { AppState, OmzEnv } from "../core/index.ts";
import { bareUnauthorized, LOCKED_SIGN_IN, readLock, refusalPage, unfinishedPage } from "../modules/identity/lock.ts";
import { VERSION_HEADER } from "../lib/update/index.ts";
import { localAdmin } from "../modules/setup/index.ts";
import { pageAnswer } from "../modules/setup/service-lock.ts";
import { uriPath, uriQuery } from "./rejections.ts";

/// The sign-in paths a caller without a session needs, by method.
const OPEN: readonly [method: string, path: RegExp][] = [
  ["GET", /^\/api\/auth\/google\/start$/],
  ["GET", /^\/api\/auth\/callback$/],
  ["GET", /^\/api\/auth\/providers$/],
  ["POST", /^\/api\/auth\/handoff$/],
  ["*", /^\/api\/auth\/handoff\/[^/]+\/(?:open|claim)$/],
  ["*", /^\/api\/auth\/logout$/],
  // Keycloak's pages for the Google broker round trip, and nothing else of it.
  ["*", /^\/kc\/realms\/[^/]+\/protocol\/openid-connect\/(?:auth|logout)$/],
  // The identity-provider redirector sends the browser to the broker's login page first.
  ["*", /^\/kc\/realms\/[^/]+\/broker\/google\/(?:login|endpoint(?:\/.*)?)$/],
  ["*", /^\/kc\/realms\/[^/]+\/broker\/after-(?:first|post)-broker-login$/],
  ["*", /^\/kc\/realms\/[^/]+\/login-actions\/.*$/],
];

/// Paths on the main host whose module signs apps in with its own tokens: the password manager's apps.
/// Chat on the main host serves only callers signed in to this server, so it stays closed.
const OWN_AUTH = [/^\/vault(?:\/|$)/];

/// Whether a path belongs to a module that checks its callers' own tokens.
export function ownAuth(path: string): boolean {
  return OWN_AUTH.some((pattern) => pattern.test(path));
}

/// Whether a module's answer at `path` is a page or a page asset, judged as at a service host.
/// Icons and manifests are found by the last path segment, so `/vault/favicon.ico` counts.
export function pageOrAsset(path: string, contentType: string | null): boolean {
  let last = path.slice(path.lastIndexOf("/") + 1);
  try {
    last = decodeURIComponent(last);
  } catch {
    // A malformed escape stays as sent.
  }
  return pageAnswer(`/${last}`, contentType);
}

/// Whether an answer on an open path is a page of Keycloak's own rather than a step of the round trip.
/// Each step of Google sign-in through Keycloak is a redirect.
/// Any other answer, such as an error after a stale or repeated step, is a page with the realm's name and theme.
export function keycloakPage(path: string, status: number): boolean {
  return path.startsWith("/kc/") && (status < 300 || status >= 400);
}

/// Whether a caller without a session may make this request under the lock.
export function openUnderLock(method: string, path: string): boolean {
  const asked = method === "HEAD" ? "GET" : method;
  return OPEN.some(([want, pattern]) => (want === "*" || want === asked) && pattern.test(path));
}

/// Whether the request is a browser loading a page (it can follow a redirect to sign in).
export function pageLoad(request: Request): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (request.headers.get("sec-fetch-mode") === "navigate") return true;
  return (request.headers.get("accept") ?? "").includes("text/html");
}

/// Whether the peer is this machine: the server's own checks (the updater's `/healthz`) come from it.
function fromLoopback(c: Context<OmzEnv>): boolean {
  const address = c.get("peer")?.address ?? "";
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

/// Whether the caller signed in: the local admin token, or a session or key the authenticator accepts.
async function signedIn(state: AppState, c: Context<OmzEnv>): Promise<boolean> {
  try {
    const headers = c.req.raw.headers;
    const actor = localAdmin.actor(state.config().dataDir, headers, c.get("peer")) ?? (await state.authenticator()(state, headers));
    if (actor.isAnonymous()) return false;
    // The auth layer takes it from here instead of asking the authenticator again.
    c.set("actor", actor);
    return true;
  } catch {
    return false;
  }
}

/// The lock's layer. It runs before every other layer, so a refused call carries no header of the server.
export function lockGate(state: AppState): MiddlewareHandler<OmzEnv> {
  return async (c, next) => {
    const lock = await readLock(state);
    if (!lock.enabled) return next();
    const path = uriPath(c.req.url);
    if (openUnderLock(c.req.method, path)) {
      await next();
      // Nothing a caller without a session gets names this server's version.
      c.res.headers.delete(VERSION_HEADER);
      // A person signed in here sees Keycloak as it answered.
      if (!keycloakPage(path, c.res.status) || (await signedIn(state, c))) return;
      const status = c.res.status >= 400 ? c.res.status : 400;
      await c.res.body?.cancel().catch(() => undefined);
      // Cleared first, so none of Keycloak's headers are carried over.
      c.res = undefined;
      c.res = pageLoad(c.req.raw) ? unfinishedPage(status) : new Response(null, { status, headers: { "cache-control": "no-store" } });
      return;
    }
    if (path === "/healthz" && fromLoopback(c)) return next();
    if (await signedIn(state, c)) return next();
    const page = pageLoad(c.req.raw);
    if (!page && ownAuth(path)) {
      // Apps that sign in with the module's own tokens reach it; a page or page asset never shows.
      await next();
      if (!pageOrAsset(path, c.res.headers.get("content-type"))) {
        // The module's answer goes back without the server's version, which would name this server.
        c.res.headers.delete(VERSION_HEADER);
        return;
      }
      await c.res.body?.cancel().catch(() => undefined);
      // Cleared first, so none of the module's headers are carried over.
      c.res = undefined;
      c.res = bareUnauthorized();
      return;
    }
    if (!page) return bareUnauthorized();
    const query = uriQuery(c.req.url);
    // A sign-in that came back refused lands on the app's root; sending it to Google again could loop.
    if (new URLSearchParams(query ?? "").has("login_error")) return refusalPage();
    const back = query === undefined ? path : `${path}?${query}`;
    return new Response(null, {
      status: 303,
      headers: { location: `${LOCKED_SIGN_IN}?return=${encodeURIComponent(back)}`, "cache-control": "no-store" },
    });
  };
}
