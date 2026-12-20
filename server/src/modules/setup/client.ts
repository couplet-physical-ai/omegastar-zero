//! A client for a server whose certificate is pinned by fingerprint, and the setup progress read with it.

import { z } from "zod";

import {
  bool,
  deserializeJson,
  HttpClient,
  type HttpClientOptions,
  serde,
  SerdeError,
  string,
} from "../../core/index.ts";
import { type SetupState, SetupStateSchema } from "./state.ts";

/// A `fetch`-like function: what `reqwest::Client` is to the Rust code.
export type HttpFetch = (url: string, init?: RequestInit) => Promise<Response>;

/// reqwest's `connect_timeout` of the pinned client.
export const CONNECT_TIMEOUT_MS = 5_000;
/// reqwest's `timeout` of the pinned client: the whole exchange, body included.
export const REQUEST_TIMEOUT_MS = 20_000;

/// A TLS configuration that trusts only the certificate with `fingerprint` (SHA-256 hex of its DER), as core's
/// `HttpClient` takes it: the pin trimmed and in lowercase hex. Names and dates are not checked; the handshake
/// signature is.
export function pinnedTlsConfig(fingerprint: string): Required<Pick<HttpClientOptions, "pinned">> {
  return { pinned: fingerprint.trim().toLowerCase() };
}

/// The message, then each source's message after `: `.
function chainText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && parts.length < 16) {
    parts.push(current instanceof Error ? current.message : String(current));
    current = sourceOf(current);
  }
  return parts.join(": ");
}

function sourceOf(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return undefined;
  const own = (error as { source?: unknown }).source;
  if (own !== undefined) return own;
  return (error as { cause?: unknown }).cause;
}

export type ClientErrorVariant =
  | { kind: "Tls"; source: unknown }
  | { kind: "Http"; source: unknown }
  | { kind: "Status"; status: number; body: string };

function clientErrorText(variant: ClientErrorVariant): string {
  switch (variant.kind) {
    case "Tls":
      return "cannot set up TLS";
    case "Http":
      return "request to the server failed";
    case "Status":
      return `the server answered ${variant.status}: ${variant.body}`;
  }
}

export class ClientError extends Error {
  readonly variant: ClientErrorVariant;

  constructor(variant: ClientErrorVariant) {
    super(clientErrorText(variant));
    this.name = "ClientError";
    this.variant = variant;
  }

  get kind(): ClientErrorVariant["kind"] {
    return this.variant.kind;
  }

  get source(): unknown {
    return this.variant.kind === "Status" ? undefined : this.variant.source;
  }

  /// The message, then each source's message after `: `.
  chain(): string {
    return chainText(this);
  }
}

/// An HTTPS client that pins the server certificate fingerprint from the pairing code.
/// It uses core's `HttpClient` with no User-Agent and checks the pin during the handshake, before writing request bytes.
/// The connection timeout is 5 s; the whole exchange timeout is 20 s.
/// `init.signal` also cancels the request.
export function pinnedClient(fingerprint: string): HttpFetch {
  const client = new HttpClient({
    userAgent: null,
    ...pinnedTlsConfig(fingerprint),
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  return (url, init) => client.fetch(url, init);
}

/// `GET /healthz`.
export interface Health {
  ok: boolean;
  version: string;
  mode: string;
  /// Each bundled service's state, `up` or `starting`, once setup is complete.
  services: Record<string, string>;
}

/// `Health`'s `Deserialize`: `services` is a `#[serde(default)] BTreeMap<String, String>`.
const HealthSchema = serde(
  z.object({
    ok: bool(),
    version: string(),
    mode: string(),
    services: serde(z.record(z.string(), string()), { default: true }),
  }),
  { name: "Health" },
);

export interface RequestOptions {
  /// Cancels the request, as dropping the Rust future did.
  signal?: AbortSignal;
}

export async function health(client: HttpFetch, base: string, options?: RequestOptions): Promise<Health> {
  return get(client, `${base}/healthz`, undefined, HealthSchema, options);
}

/// `GET /api/setup/state`. With the setup token the answer includes the pairing code.
export async function fetchState(
  client: HttpFetch,
  base: string,
  token?: string,
  options?: RequestOptions,
): Promise<SetupState> {
  return get(client, `${base}/api/setup/state`, token, SetupStateSchema, options);
}

async function get<S extends z.ZodType>(
  client: HttpFetch,
  url: string,
  token: string | undefined,
  schema: S,
  options: RequestOptions | undefined,
): Promise<z.output<S>> {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers["authorization"] = `Setup ${token}`;
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = options?.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  const cancelled = (): boolean => options?.signal?.aborted === true;
  let response: Response;
  try {
    response = await client(url, { method: "GET", headers, signal });
  } catch (error) {
    if (cancelled()) throw options?.signal?.reason;
    throw new ClientError({ kind: "Http", source: error });
  }
  if (response.status >= 200 && response.status < 300) {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (cancelled()) throw options?.signal?.reason;
      throw new ClientError({ kind: "Http", source: error });
    }
    try {
      // reqwest's `Response::json`: `serde_json::from_slice`.
      return deserializeJson(bytes, schema, { paths: false });
    } catch (error) {
      if (error instanceof SerdeError) throw new ClientError({ kind: "Http", source: error });
      throw error;
    }
  }
  let body = "";
  try {
    body = await response.text();
  } catch {
    if (cancelled()) throw options?.signal?.reason;
    body = "";
  }
  throw new ClientError({ kind: "Status", status: response.status, body });
}
