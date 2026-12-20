//! The `/kc` and `/kc/*` reverse proxy to Keycloak.

import type { Context } from "hono";

import { type AppState, HttpClient, type HttpInit, OmzError, type OmzEnv } from "../../core/index.ts";
import { baseUrl, upstream } from "./kc.ts";

const HOP_BY_HOP: readonly string[] = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
const FORWARDED_FOR = "x-forwarded-for";
const FORWARDED_HOST = "x-forwarded-host";
const FORWARDED_PROTO = "x-forwarded-proto";

/// `Client::builder().redirect(Policy::none()).connect_timeout(10 s).timeout(60 s)`: no User-Agent of its own,
/// 3xx answers handed back as they are.
const CLIENT = new HttpClient({ redirect: "none", connectTimeoutMs: 10_000, timeoutMs: 60_000 });

/// Statuses whose response never has a body; `new Response(body)` refuses one for them.
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/// Passes `/kc/*` to Keycloak unchanged.
/// It streams both bodies and never follows redirects, so browsers can reach the sign-in pages through the server.
/// Mount this handler with `app.all("/kc", h)` and `app.all("/kc/*", h)`.
/// Failures return the JSON error body directly, as `unwrap_or_else(IntoResponse::into_response)` did.
export function proxy(state: AppState): (c: Context<OmzEnv>) => Promise<Response> {
  return async (c) => {
    try {
      return await forward(state, c.req.raw, c.get("peer")?.address);
    } catch (error) {
      if (error instanceof OmzError) return error.toResponse();
      throw error;
    }
  };
}

/// The request target as `uri.path_and_query()` gives it, and the authority when the URL names one.
/// Bun gives an absolute URL built from the Host header, or only the target when there is no Host header.
function splitUrl(url: string): { target: string; authority: string | undefined } {
  const scheme = url.indexOf("://");
  if (url.startsWith("/") || scheme < 0) return { target: url === "" ? "/" : url, authority: undefined };
  const rest = url.slice(scheme + 3);
  const end = rest.search(/[/?#]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  let target = end < 0 ? "/" : rest.slice(end);
  if (target.startsWith("?")) target = `/${target}`;
  const hash = target.indexOf("#");
  if (hash >= 0) target = target.slice(0, hash);
  return { target, authority };
}

async function forward(state: AppState, request: Request, peer: string | undefined): Promise<Response> {
  const base = baseUrl(state);
  const { target, authority } = splitUrl(request.url);
  let url: URL;
  try {
    url = new URL(target, base);
  } catch (source) {
    // `Url::join` fails only on a scheme-relative target (`//host…`) whose host does not parse; the wording
    // is the URL parser's own.
    throw OmzError.badRequest("invalid_path", `cannot proxy ${target}: ${errorText(source)}`);
  }
  // `uri.authority()` is set only for HTTP/2 and absolute-form targets.
  // Bun puts the Host header into the URL. Use its authority as `uri.authority()` only when the request has no Host header.
  const headers = forwardHeaders(request.headers, peer, request.headers.has("host") ? undefined : authority);
  const init: HttpInit & { decompress: boolean } = {
    method: request.method,
    headers,
    // reqwest with `Policy::none()` hands 3xx answers back as they are.
    redirect: "manual",
    // The Rust client has no decompression feature: bodies and Content-Encoding pass through untouched.
    decompress: false,
    // A caller that goes away cancels the exchange, as dropping the axum handler future did; core adds the 60 s.
    signal: request.signal,
  };
  if (request.method !== "GET" && request.method !== "HEAD" && request.body !== null) {
    init.body = request.body;
    (init as { duplex?: string }).duplex = "half";
  }
  let response: Response;
  try {
    response = await CLIENT.fetch(url, init);
  } catch (error) {
    throw upstream(error);
  }
  const status = response.status;
  return new Response(NULL_BODY.has(status) ? null : response.body, {
    status,
    headers: withoutHopByHop(response.headers),
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withoutHopByHop(headers: Headers): Headers {
  const out = new Headers();
  // Iteration yields each Set-Cookie on its own, so every cookie Keycloak sets comes back.
  for (const [name, value] of headers) {
    if (!HOP_BY_HOP.includes(name)) out.append(name, value);
  }
  return out;
}

/// `HeaderValue::to_str`: the value when it is visible ASCII (tabs and spaces allowed), else nothing.
function toStr(value: string | null): string | undefined {
  if (value === null) return undefined;
  return /^[\t\x20-\x7e]*$/.test(value) ? value : undefined;
}

/// `HeaderValue::from_str`: whether `value` may be sent as a header value.
function validValue(value: string): boolean {
  return /^[\t\x20-\x7e\x80-\xff]*$/.test(value);
}

/// The request headers for Keycloak, without hop-by-hop headers and the server's own credentials.
/// `X-Forwarded-For` gains the peer and `X-Forwarded-Proto` is `https`.
/// `X-Forwarded-Host` is the host the browser used, port included.
export function forwardHeaders(incoming: Headers, peer: string | undefined, authority: string | undefined): Headers {
  const headers = withoutHopByHop(incoming);
  headers.delete("host");
  const auth = toStr(headers.get("authorization"));
  const ours = auth !== undefined && (auth.startsWith("Setup ") || auth.startsWith("Bearer omz_"));
  if (ours) headers.delete("authorization");
  const earlier = toStr(incoming.get(FORWARDED_FOR));
  let chain: string | undefined;
  if (earlier !== undefined && peer !== undefined) chain = `${earlier}, ${peer}`;
  else if (peer !== undefined) chain = peer;
  else if (earlier !== undefined) chain = earlier;
  const host = toStr(incoming.get("host")) ?? authority;
  const pairs: [string, string | undefined][] = [
    [FORWARDED_FOR, chain],
    [FORWARDED_HOST, host],
    [FORWARDED_PROTO, "https"],
  ];
  for (const [name, value] of pairs) {
    if (value !== undefined && validValue(value)) headers.set(name, value);
  }
  return headers;
}
