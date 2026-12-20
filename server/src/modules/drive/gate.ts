/**
 * The Drive host (`drive.<domain>`) for desktop and phone sync apps. A small local server between the host registry
 * and the engine. It passes the paths the sync apps use (WebDAV, tus uploads, LibreGraph, the sharing
 * and capabilities API, sign-in discovery). It answers 404 to everything else, so the engine's own web pages are never
 * served. Bodies stream both ways.
 */

import { isCallerAbort, logger } from "../../core/index.ts";

const log = logger("omz_drive::gate");

/** Path prefixes the sync apps need. */
export const OPEN = [
  "/remote.php/",
  "/dav/",
  "/webdav",
  "/data/",
  "/ocs/",
  "/graph/",
  "/status.php",
  "/.well-known/",
  "/app/list",
  "/archiver",
] as const;

const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "host"];

/** Whether the gate passes `path` on. Dot segments and encoded slashes are refused. */
export function open(path: string): boolean {
  if (/(^|\/)\.\.?(\/|$)/u.test(path) || /%2f|%5c|%2e/iu.test(path)) return false;
  return OPEN.some((prefix) => (prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix || path.startsWith(`${prefix}/`) || path.startsWith(`${prefix}?`)));
}

let upstream: string | null = null;
let address: Promise<string> | null = null;

/** Where the gate sends requests: the engine's `host:port`. */
export function pointAt(addr: string | null): void {
  upstream = addr;
}

function closed(): Response {
  return new Response("Nothing here. Open Drive in the app, or add this address to the desktop or phone app.\n", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/** Sends `request` to the engine and its answer back. */
export async function pass(request: Request, to: string | null = upstream): Promise<Response> {
  const url = new URL(request.url);
  if (!open(url.pathname)) return closed();
  if (to === null) return new Response("Drive is starting.\n", { status: 503, headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "10" } });
  const headers = new Headers();
  for (const [name, value] of request.headers) if (!HOP_BY_HOP.includes(name.toLowerCase())) headers.set(name, value);
  headers.set("x-forwarded-proto", "https");
  try {
    const answer = await fetch(`http://${to}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? null : request.body,
      redirect: "manual",
      signal: request.signal,
      // A stream body needs half duplex.
      duplex: "half",
    } as RequestInit);
    const out = new Headers();
    for (const [name, value] of answer.headers) if (!HOP_BY_HOP.includes(name.toLowerCase())) out.set(name, value);
    return new Response(answer.body, { status: answer.status, headers: out });
  } catch (error) {
    // A caller that went away answers nobody and logs nothing.
    if (!isCallerAbort(error, request.signal)) log.warn("the Drive host cannot reach the engine", { error: String(error) });
    return new Response("Drive does not answer.\n", { status: 502, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
}

/** Starts the gate once and answers its loopback address. */
export function start(): Promise<string> {
  if (address === null) {
    address = (async () => {
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, maxRequestBodySize: Number.MAX_SAFE_INTEGER, fetch: (request) => pass(request) });
      return `127.0.0.1:${server.port}`;
    })();
    address.catch(() => {
      address = null;
    });
  }
  return address;
}
