// HTTPS clients with certificate pinning, built on core's `HttpClient`.

// Core sends HTTP/1.1 requests through `node:https`.
// Every request uses `User-Agent: omegastar-zero/<version>`.
// Connection timeout is 10 seconds; request timeout is 300 seconds, overridable with `init.timeoutMs`.
// Redirects and proxies follow reqwest defaults.
// Response bodies are not decompressed.

// - A pin accepts only the leaf whose SHA-256 matches it.
//   Rust's `Pinned` verifier skips issuer, host-name, and date validation.
//   Core checks the leaf after the TLS handshake and before request bytes are sent.
//   A wrong pin raises `PinMismatch`, code `ERR_TLS_CERT_PIN_MISMATCH`.
//   TLS still verifies the leaf's signature with its public key.
// - Without a pin, `rejectUnauthorized: true` delegates verification to the TLS library.
//   The certificate chain must reach a trusted root. Dates and host names must validate.
//   Failed validation ends the handshake before request bytes are sent.
//   Errors include `DEPTH_ZERO_SELF_SIGNED_CERT`, `CERT_HAS_EXPIRED`, and `ERR_TLS_CERT_ALTNAME_INVALID`.

// TLS differences from reqwest and rustls reflect the selected libraries.
// - Bun and core return errors such as `connect ECONNREFUSED 127.0.0.1:1` and `self signed certificate`.
//   reqwest/hyper/rustls return chains such as `error sending request for url (…): client error (Connect): …`.
//   Accepted inputs, rejected inputs, status codes, and request bytes are unchanged.
// - Core trusts platform roots, including the system store and `SSL_CERT_FILE`, or Bun's bundled roots.
//   Core also trusts certificates in `NODE_EXTRA_CA_CERTS`.
//   rustls-platform-verifier used the system store.
// - The platform's certificate verdict still applies. Core also applies webpki's refusals.
//   A CA certificate served as the leaf fails with `ERR_TLS_CERT_CA_USED_AS_END_ENTITY`.
//   A leaf without subject alternative names fails with `ERR_TLS_CERT_NO_SUBJECT_ALT_NAME`.
//   Both refusals happen before request bytes are sent.
//   webpki rejected SHA-1 and RSA keys below 2048 bits under a trusted root; this implementation accepts them.
// - `probeCertificate` captures an untrusted leaf from the TLS handshake through core's `captureLeafCertificate`.
//   Core uses the proxy named by the environment. The probe sends no request.
//   The Rust probe sent a GET through a capturing verifier.
// - `connect` reports a 4xx or 5xx response as `HTTP status <code> <reason>`.


import { createHash } from "node:crypto";

import { captureLeafCertificate, HttpClient, type HttpInit, PinMismatch } from "../../core/http.ts";
import { USER_AGENT } from "../../core/version.ts";
import { ProfileError } from "./errors.ts";
import type { PairingCode } from "./pairing.ts";

const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 300_000;
const PROBE_TIMEOUT_MS = 5_000;
/// The error code of a connection whose leaf certificate is not the pinned one (core's `PinMismatch`).
export const PIN_MISMATCH = "ERR_TLS_CERT_PIN_MISMATCH";
const ALPN = "http/1.1";

/// Lowercase hex SHA-256 of a certificate's DER bytes: the value clients pin.
export function fingerprintOf(der: Uint8Array): string {
  return createHash("sha256").update(der).digest("hex");
}

/// The Bun `tls` options of `fetch(url, { tls })` and `new WebSocket(url, { tls })`.
export type TlsOptions = BunFetchRequestInitTLS;

/// `init` of `PinnedClient.fetch`: core's request options, `RequestInit` plus the total time of this request
/// (`RequestBuilder::timeout`). Keys core does not know (Bun's `decompress`, say) are ignored; nothing is ever
/// decompressed.
export type PinnedInit = HttpInit;

/// An HTTPS client for one server (the Rust `reqwest::Client` of `pinned_client`).
export interface PinnedClient {
  /// `fetch` that checks the server's certificate as the client was built to. Rejects like `fetch`: the abort
  /// reason for an aborted or timed-out request, else the library's error (a pin mismatch has `code`
  /// `ERR_TLS_CERT_PIN_MISMATCH`).
  fetch(url: string | URL, init?: PinnedInit): Promise<Response>;
  /// `tlsConfig(fingerprint)` of the same fingerprint.
  readonly tls: TlsOptions;
}

/// The pin of `fingerprint` as lowercase hex without colons, or `undefined` for none: an empty fingerprint
/// counts as none. Any other value must be 32 bytes of hex, with or without colons, in any case.
function pinOf(fingerprint: string | null | undefined): string | undefined {
  if (fingerprint === undefined || fingerprint === null || fingerprint === "") return undefined;
  const hex = fingerprint.replaceAll(":", "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new ProfileError({ kind: "fingerprint" });
  }
  return hex.toLowerCase();
}

/// The TLS settings of `pinnedClient`, for connections it does not open, such as web sockets.
/// Without a fingerprint the platform verifies the certificate (Bun's trusted roots and the host name).
/// With one, `checkServerIdentity` accepts only a leaf with the matching SHA-256, instead of checking its name.
/// Bun checks the chain before calling `checkServerIdentity`. A pin cannot accept a self-signed certificate
/// that no trusted root signed. Use `pinnedClient(fingerprint).fetch` to reach that server.
/// Bun's `WebSocket` ignores `checkServerIdentity`, so a pin adds nothing to its platform check.
export function tlsConfig(fingerprint?: string | null): TlsOptions {
  return tlsOptions(pinOf(fingerprint));
}

function tlsOptions(pin: string | undefined): TlsOptions {
  if (pin === undefined) {
    return { rejectUnauthorized: true, ALPNProtocols: ALPN };
  }
  return {
    rejectUnauthorized: true,
    ALPNProtocols: ALPN,
    checkServerIdentity: (_host, cert) =>
      cert.raw !== undefined && fingerprintOf(cert.raw) === pin ? undefined : new PinMismatch(),
  };
}

/// An HTTPS client for one server.
/// With a fingerprint it accepts exactly the leaf certificate whose SHA-256 matches, whatever its name or issuer.
/// Without one it verifies certificates against the system's trusted roots.
/// Every request says `User-Agent: omegastar-zero/<version>`, connects within 10 s and ends within 300 s
/// unless `init.timeoutMs` says otherwise.
export function pinnedClient(fingerprint?: string | null): PinnedClient {
  const pin = pinOf(fingerprint);
  const http = new HttpClient({
    userAgent: USER_AGENT,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    timeoutMs: REQUEST_TIMEOUT_MS,
    ...(pin === undefined ? {} : { pinned: pin }),
  });
  return { fetch: (url, init) => http.fetch(url, init), tls: tlsOptions(pin) };
}

/// What a server's certificate is, seen before trusting it.
export type Certificate =
  /// A certificate the system's trusted roots accept: nothing to pin.
  | { kind: "Trusted" }
  /// Any other certificate, with the SHA-256 of its leaf to show and pin.
  | { kind: "Untrusted"; fingerprint: string };

/// The Display of an error: its message.
function shown(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/// Drops a body nobody reads, as dropping a reqwest `Response` does.
async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/// Connects to `url`'s `/healthz` and reports its certificate, without trusting it for anything else.
export async function probeCertificate(url: string): Promise<Certificate> {
  const health = `${url.replace(/\/+$/, "")}/healthz`;
  let failure: unknown;
  try {
    await discard(await pinnedClient().fetch(health, { timeoutMs: PROBE_TIMEOUT_MS }));
    return { kind: "Trusted" };
  } catch (error) {
    // Not trusted, or not there: look at the certificate without trusting it.
    failure = error;
  }
  let target: URL | undefined;
  try {
    target = new URL(health);
  } catch {
    target = undefined;
  }
  // No TLS, or no URL: there is no certificate to see, and the trusted attempt says why nothing answered.
  if (target?.protocol !== "https:") {
    throw new ProfileError({ kind: "unreachable", tried: `${url} (${shown(failure)})` });
  }
  let leaf: Uint8Array | undefined;
  try {
    leaf = await captureLeafCertificate(target, { timeoutMs: PROBE_TIMEOUT_MS });
  } catch (error) {
    throw new ProfileError({ kind: "unreachable", tried: `${url} (${shown(error)})` });
  }
  if (leaf === undefined) {
    throw new ProfileError({ kind: "unreachable", tried: `${url} (no certificate)` });
  }
  return { kind: "Untrusted", fingerprint: fingerprintOf(leaf) };
}

/// A server reached through a pairing code.
export interface Connected {
  /// `https://<host>:<port>` of the first address that answered.
  url: string;
  client: PinnedClient;
}

/// Tries every address of `code` in order and returns the first whose `/healthz` answers
/// over a connection that presents the pinned certificate.
export async function connect(code: PairingCode): Promise<Connected> {
  const client = pinnedClient(code.fingerprint);
  const tried: string[] = [];
  for (const url of code.urls()) {
    try {
      const answer = await client.fetch(`${url}/healthz`, { timeoutMs: PROBE_TIMEOUT_MS });
      await discard(answer);
      // `error_for_status`: a 4xx or 5xx answer is a failure.
      if (answer.status >= 400 && answer.status <= 599) {
        throw new Error(`HTTP status ${answer.status} ${answer.statusText}`.trimEnd());
      }
      return { url, client };
    } catch (error) {
      tried.push(`${url} (${shown(error)})`);
    }
  }
  throw new ProfileError({ kind: "unreachable", tried: tried.join("; ") });
}
