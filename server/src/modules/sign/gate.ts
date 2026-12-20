//! The Sign host: what recipients reach at `sign.<domain>` (or Sign's dedicated port). The server's host proxy
//! sends that host here, a listener on the loopback, which passes recipients' pages to the engine and answers
//! 404 for the engine's own accounts, settings, admin and API pages: nobody signs in to the engine.

import { HttpClient, isCallerAbort, OmzError, logger } from "../../core/index.ts";
import type { AppState } from "../../core/index.ts";
import { pool } from "./people.ts";

const log = logger("omz_sign::gate");

/** Where the gate sends recipients, and the origin the engine expects of its own pages. */
interface Upstream {
  /** `127.0.0.1:port`, as Rust's `SocketAddr` displays. */
  addr: string;
  /** `https://sign.example.com`: the engine's `NEXT_PUBLIC_WEBAPP_URL`, which its CSRF check compares with `Origin`. */
  origin: string;
}

let address: Promise<string> | null = null;
/// The gate's listener once it runs.
let listener: ReturnType<typeof Bun.serve> | null = null;
let upstreamTarget: Upstream | null = null;

/** The largest request body passed on, such as a signature image. */
const MAX_BODY = 64 << 20;
const TIMEOUT_MS = 300_000;
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
] as const;

/** Path prefixes of the engine that recipients never need. */
const CLOSED = [
  "/signin",
  "/signup",
  "/forgot-password",
  "/reset-password",
  "/verify-email",
  "/unverified-account",
  "/check-email",
  "/admin",
  "/settings",
  "/inbox",
  "/dashboard",
  "/t/",
  "/o/",
  "/embed",
  "/team",
  "/organisation",
  "/api/v1/",
  "/api/v2/",
  "/api/v2-beta/",
  "/api/auth/email-password",
  "/api/auth/oauth",
  "/api/auth/passkey",
] as const;

/** Whether recipients may reach `path` of the engine. */
export function open(path: string): boolean {
  return path !== "/" && !CLOSED.some((prefix) => path.startsWith(prefix));
}

/**
 * The path after resolving `.` and `..` as the engine's fetch URL parser does.
 * `%2e` counts as a dot and `\` as a slash. Returns `null` when parsing fails.
 */
export function resolvedPath(path: string): string | null {
  try {
    return new URL(`http://127.0.0.1${path}`).pathname;
  } catch {
    return null;
  }
}

/**
 * The gate refuses `path` if the written path or its resolved path is closed.
 * v0.2.5 checked only the written path. Thus `/sign/../admin` passed and reached the engine as `/admin`.
 */
export function refused(path: string): boolean {
  const resolved = resolvedPath(path);
  return !open(path) || resolved === null || !open(resolved);
}

/** Points the gate at the engine's address; `publicUrl` is where the engine thinks its pages are. */
export function pointAt(addr: string, publicUrl: string): void {
  let origin = "";
  try {
    origin = new URL(publicUrl).origin;
  } catch {
    origin = "";
  }
  upstreamTarget = { addr, origin };
}

/**
 * Points the gate at `addr` only while it has no address of its own yet.
 * After a server start the engine still runs where the stored state says.
 * The gate answers from there at once instead of 503, until the engine's first pass points it itself.
 */
export function resumeAt(addr: string | null, publicUrl: string | null): boolean {
  if (upstreamTarget !== null || addr === null || publicUrl === null) return false;
  pointAt(addr, publicUrl);
  return true;
}

/// Where the engine ran before this start, while `stored` reads it; requests wait for it instead of a 503.
let resuming: Promise<void> | null = null;

/// How long a request waits for the stored address at most.
export const RESUME_WAIT_MS = 10_000;

/**
 * Reads the engine's stored address with `stored` and points the gate there ([`resumeAt`]).
 * Until it is read, a request without an address waits for it, up to [`RESUME_WAIT_MS`].
 */
export function resumeFrom(stored: () => Promise<{ addr: string | null; publicUrl: string | null } | null>): void {
  const read = stored()
    .then((found) => {
      if (found !== null) resumeAt(found.addr, found.publicUrl);
    })
    .catch(() => undefined);
  const done = read.finally(() => {
    if (resuming === done) resuming = null;
  });
  resuming = done;
}

/**
 * Closes the gate and forgets its address and the engine's, as before the first start.
 * Tests that start the gate on a port of their choice call it first, since one process runs many test files.
 */
export function reset(): void {
  listener?.stop(true);
  listener = null;
  address = null;
  upstreamTarget = null;
  resuming = null;
}

/// The engine's address, waiting for the stored one while it is read.
async function upstreamOrStored(): Promise<Upstream | null> {
  const wait = resuming;
  if (upstreamTarget === null && wait !== null) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([wait, new Promise<void>((resolve) => (timer = setTimeout(resolve, RESUME_WAIT_MS)))]);
    clearTimeout(timer);
  }
  return upstream();
}

function upstream(): Upstream | null {
  return upstreamTarget === null ? null : { ...upstreamTarget };
}

/**
 * The `Origin` to pass on. The engine accepts changes only from its own origin, the Sign host's canonical
 * address. A page can be opened under another name of the same host, such as its IP address and port
 * next to `sign.<domain>`. The browser then sends that name as its origin.
 * The request is still same-origin, so it passes on as the canonical origin.
 * Any other origin passes on unchanged, and the engine refuses it.
 */
export function originFor(origin: string | null, host: string | null, canonical: string): string | null {
  if (origin === null) {
    return null;
  }
  const rest = origin.startsWith("https://")
    ? origin.slice("https://".length)
    : origin.startsWith("http://")
      ? origin.slice("http://".length)
      : null;
  const sameSite = host !== null && rest !== null && asciiLower(rest) === asciiLower(host);
  return sameSite && canonical !== "" ? canonical : origin;
}

/** Rust's `eq_ignore_ascii_case` compares ASCII letters only. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** The recipient token of a signing page path, `/sign/<token>` and the pages under it. */
export function signingToken(path: string): string | null {
  if (!path.startsWith("/sign/")) {
    return null;
  }
  const token = path.slice("/sign/".length).split("/")[0] ?? "";
  return token === "" ? null : token;
}

/**
 * Whether the document behind a recipient's token was voided: the engine still shows its page, but nothing on it
 * can be signed, so the gate says so instead.
 */
async function voided(app: AppState, token: string): Promise<boolean> {
  try {
    const engineDb = await pool(app);
    const rows = await engineDb.unsafe(
      'SELECT e.status::text FROM "Recipient" r JOIN "Envelope" e ON e.id = r."envelopeId" WHERE r.token = $1',
      [token],
    );
    const status = (rows[0] as { status?: string | null } | undefined)?.status ?? null;
    return status === "CANCELLED";
  } catch {
    return false;
  }
}

function voidedPage(): Response {
  return new Response(
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
      "<title>Document voided</title><style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;" +
      "line-height:1.5;color:#1f2328;background:#fff}@media(prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}}</style>" +
      "</head><body><main><h1>This document was voided</h1><p>The sender cancelled it, so it can no longer be signed. " +
      "Ask them for a new link if you still need to sign.</p></main></body></html>",
    { status: 410, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

/**
 * Starts the gate once and answers its loopback address.
 * `port` is the one to take when it is free: the gate's port before a server start, where the service host still
 * points. Otherwise the system picks one.
 */
export function start(app: AppState, port = 0): Promise<string> {
  if (address === null) {
    address = (async () => {
      let server: ReturnType<typeof Bun.serve>;
      // `Client::builder().redirect(Policy::none()).timeout(TIMEOUT)`: no User-Agent, the engine's redirects passed
      // back to the browser as they are, bodies not decompressed.
      const client = new HttpClient({ redirect: "none", timeoutMs: TIMEOUT_MS });
      const serve = (on: number): ReturnType<typeof Bun.serve> =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: on,
          // Bodies are capped at MAX_BODY in `forward`, which answers 413 itself.
          maxRequestBodySize: MAX_BODY * 2,
          idleTimeout: 0,
          fetch: (request) => pass(app, client, request),
          error: (error) => {
            log.warn("the Sign host stopped", { error: String(error) });
            return unavailableResponse("the signing engine does not answer");
          },
        });
      try {
        try {
          server = serve(port);
        } catch (error) {
          if (port === 0) throw error;
          server = serve(0);
        }
      } catch (error) {
        throw unavailable(`cannot open the Sign host: ${error instanceof Error ? error.message : String(error)}`);
      }
      listener = server;
      return `127.0.0.1:${server.port}`;
    })();
    // A failed start is tried again next time, as `OnceCell::get_or_try_init` does.
    address.catch(() => {
      address = null;
    });
  }
  return address;
}

const UNAVAILABLE_HINT = "sign.admin_status shows the engine.";

function unavailable(message: string): OmzError {
  return OmzError.domain(503, "sign_not_ready", message, UNAVAILABLE_HINT);
}

/** `unavailable(message).into_response()`: the error body of contract/errors.md. */
function unavailableResponse(message: string): Response {
  return unavailable(message).toResponse();
}

function closed(): Response {
  return new Response("Nothing here. Open the signing link you were sent.\n", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

function passed(name: string): boolean {
  const lower = name.toLowerCase();
  return !(HOP_BY_HOP as readonly string[]).includes(lower) && lower !== "host";
}

/** The request target (`/path?query`) of the URL Bun hands over. */
function requestTarget(url: string): string {
  const scheme = url.indexOf("://");
  const slash = url.indexOf("/", scheme < 0 ? 0 : scheme + 3);
  return slash < 0 ? "/" : url.slice(slash);
}

/** Sends `request` on to the engine and its answer back. */
async function pass(app: AppState, client: HttpClient, request: Request): Promise<Response> {
  const target = requestTarget(request.url);
  const path = target.split("?")[0] ?? "/";
  // Check both the path Bun provides and the path the engine resolves.
  // This is stricter than v0.2.5, which checked only the first path.
  if (refused(path)) {
    return closed();
  }
  const token = signingToken(path);
  if (token !== null && (await voided(app, token))) {
    return voidedPage();
  }
  const up = await upstreamOrStored();
  if (up === null) {
    return unavailableResponse("the signing engine is not running");
  }
  return forward(client, up, request, target);
}

/** Reads the whole body, or `null` once it goes past MAX_BODY. */
async function readBody(request: Request): Promise<Uint8Array | null> {
  const stream = request.body;
  if (stream === null) {
    return new Uint8Array(0);
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.length;
    if (size > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

async function forward(client: HttpClient, up: Upstream, request: Request, target: string): Promise<Response> {
  const url = `http://${up.addr}${target}`;
  const bytes = await readBody(request).catch(() => null);
  if (bytes === null) {
    return new Response("too large\n", { status: 413, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  // Append browser headers one by one, as `RequestBuilder::header` does.
  // Preserve the order from the listener's `Headers`; Bun joins repeated names, while hyper kept arrival order.
  const headers: [string, string][] = [];
  for (const [name, value] of request.headers) {
    if (passed(name) && name.toLowerCase() !== "origin") {
      headers.push([name, value]);
    }
  }
  const origin = originFor(request.headers.get("origin"), request.headers.get("host"), up.origin);
  if (origin !== null) {
    headers.push(["origin", origin]);
  }
  const host = request.headers.get("host");
  if (host !== null) {
    headers.push(["x-forwarded-host", host]);
  }
  const method = request.method;
  let answer: Response;
  try {
    // Send the body unchanged for every method, as `RequestBuilder::body` does.
    // The timeout covers the exchange and response body. A disconnect aborts both, as hyper drops the handler future.
    answer = await client.fetch(url, { method, headers, body: bytes, signal: request.signal });
  } catch (error) {
    // A caller that went away answers nobody and logs nothing, as hyper's dropped handler future did.
    if (!isCallerAbort(error, request.signal)) log.warn("the signing engine did not answer through the Sign host", { error: error instanceof Error ? error.message : String(error) });
    return unavailableResponse("the signing engine does not answer");
  }
  let body: ArrayBuffer;
  try {
    body = await answer.arrayBuffer();
  } catch (error) {
    if (!isCallerAbort(error, request.signal)) log.warn("the signing engine's answer broke off", { error: error instanceof Error ? error.message : String(error) });
    return unavailableResponse("the signing engine's answer broke off");
  }
  const out = new Headers();
  for (const [name, value] of answer.headers) {
    if (passed(name) && name.toLowerCase() !== "set-cookie") {
      out.append(name, value);
    }
  }
  for (const cookie of answer.headers.getSetCookie()) {
    out.append("set-cookie", cookie);
  }
  const empty = NULL_BODY_STATUS.has(answer.status) || method === "HEAD";
  return new Response(empty ? null : body, { status: answer.status, headers: out });
}
