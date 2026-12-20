// HTTP for live checks: the caller's credential, self-signed TLS and certificate pinning.

import { connect } from "node:tls";

export interface HttpOptions {
  /** "Bearer omz_k_…", "Setup …", or a bare token (sent as Bearer). */
  token?: string;
  insecure: boolean;
  /** SHA-256 of the server's leaf certificate (hex, colons allowed). */
  fingerprint?: string;
  timeoutSeconds: number;
}

/** The Authorization header value: API keys and sessions are `Bearer <token>`, the setup token `Setup <token>`. */
export function authorization(token: string | undefined): string | undefined {
  if (token === undefined || token === "") return undefined;
  if (/^(Bearer|Setup|Basic) /.test(token)) return token;
  return `Bearer ${token}`;
}

export function normalizeFingerprint(value: string): string {
  return value.replaceAll(":", "").trim().toLowerCase();
}

const pinned = new Map<string, Promise<string>>();

/** The SHA-256 fingerprint (lowercase hex) of the leaf certificate served at host:port. */
export function peerFingerprint(url: URL, timeoutSeconds: number): Promise<string> {
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  const key = `${url.hostname}:${port}`;
  let pending = pinned.get(key);
  if (!pending) {
    pending = new Promise<string>((resolve, reject) => {
      const servername = /^[0-9.]+$|:/.test(url.hostname) ? undefined : url.hostname;
      const socket = connect({ host: url.hostname, port, rejectUnauthorized: false, ...(servername ? { servername } : {}) }, () => {
        const cert = socket.getPeerCertificate();
        socket.end();
        if (!cert || !cert.fingerprint256) reject(new Error(`no certificate from ${key}`));
        else resolve(normalizeFingerprint(cert.fingerprint256));
      });
      socket.setTimeout(timeoutSeconds * 1000, () => {
        socket.destroy();
        reject(new Error(`TLS handshake with ${key} timed out`));
      });
      socket.on("error", reject);
    });
    pinned.set(key, pending);
  }
  return pending;
}

export class HttpError extends Error {}

/** fetch with the options applied; throws HttpError on transport failures and pin mismatches. */
export async function request(url: string, init: RequestInit, options: HttpOptions): Promise<Response> {
  const parsed = new URL(url);
  const headers = new Headers(init.headers);
  const auth = authorization(options.token);
  if (auth !== undefined && !headers.has("authorization")) headers.set("authorization", auth);
  let insecure = options.insecure;
  if (parsed.protocol === "https:" && options.fingerprint !== undefined) {
    const got = await peerFingerprint(parsed, options.timeoutSeconds);
    const want = normalizeFingerprint(options.fingerprint);
    if (got !== want) throw new HttpError(`certificate fingerprint of ${parsed.host} is ${got}, expected ${want}`);
    insecure = true;
  }
  // The caller's own signal (the MCP SDK aborts its requests on close) still applies.
  const timeout = AbortSignal.timeout(options.timeoutSeconds * 1000);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  try {
    return await fetch(url, {
      ...init,
      headers,
      signal,
      redirect: "manual",
      ...(insecure ? { tls: { rejectUnauthorized: false } } : {}),
    });
  } catch (error) {
    throw new HttpError(`${init.method ?? "GET"} ${url}: ${(error as Error).message}`);
  }
}

export async function getJson(url: string, options: HttpOptions): Promise<unknown> {
  const response = await request(url, { method: "GET", headers: { accept: "application/json" } }, options);
  const text = await response.text();
  if (!response.ok) throw new HttpError(`GET ${url} answered ${response.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(`GET ${url} did not answer JSON: ${text.slice(0, 200)}`);
  }
}
