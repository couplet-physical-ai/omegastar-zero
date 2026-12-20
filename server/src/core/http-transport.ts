//! Core's [`HttpClient`](./http.ts) connections use `node:http` and `node:https`.
//! The Agents provide keep-alive pools and proxy tunnels through `proxyEnv`.
//! The implementation adds reqwest behaviors absent from Node: a combined connection timeout, abort handling
//! that closes an opening connection, leaf pinning, and webpki certificate checks.
//! The timeout includes name lookup, TCP, the proxy tunnel, and the TLS handshake.
//! Certificate checks run after the handshake and before any request bytes are sent.
//! [`webpki.ts`](./webpki.ts) implements the additional certificate checks.

import { createHash, X509Certificate } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";

import { markConnectError } from "./error.ts";
import { Proxies } from "./http-proxy.ts";
import { ANY_SIGALGS, peerChain, WEBPKI_SIGALGS, webpkiChainRefusal, webpkiLeafKeyRefusal } from "./webpki.ts";

/// How long an idle pooled connection stays open, as hyper's `pool_idle_timeout` (90 s).
export const POOL_IDLE_TIMEOUT_MS = 90_000;
/// Time the core client gives a connection to open, as its `connect_timeout(10s)`.
export const CONNECT_TIMEOUT_MS = 10_000;
/// TCP keepalive idle time of new connections, as reqwest's `tcp_keepalive` (15 s).
const TCP_KEEPALIVE_MS = 15_000;

/// The request option carries the abort signal to the connection being opened.
export const SIGNAL = Symbol("omz.http.signal");

/// Connect-timeout error matching reqwest's connect error.
export class ConnectTimeout extends Error {
  readonly code = "ConnectionTimeout";

  constructor(origin: string) {
    super(`connection to ${origin} timed out`);
    this.name = "ConnectTimeout";
  }
}

/// A server certificate whose SHA-256 is not the pinned one.
export class PinMismatch extends Error {
  readonly code = "ERR_TLS_CERT_PIN_MISMATCH";

  constructor() {
    super("invalid peer certificate: ApplicationVerificationFailure");
    this.name = "PinMismatch";
  }
}

/// Identifies certificates accepted by the TLS library but rejected by webpki's v0.2.5 verifier.
/// Reasons include a CA used as the server leaf, a leaf without subjectAltName, unsupported signatures or issuer keys,
/// and distrusted keys. [`webpkiChainRefusal`](./webpki.ts) checks the chain.
export class CertificateRefused extends Error {
  constructor(
    message: string,
    readonly code:
      | "ERR_TLS_CERT_CA_USED_AS_END_ENTITY"
      | "ERR_TLS_CERT_NO_SUBJECT_ALT_NAME"
      | "ERR_TLS_CERT_UNSUPPORTED_SIGNATURE_ALGORITHM"
      | "ERR_TLS_CERT_UNSUPPORTED_KEY"
      | "ERR_TLS_CERT_DISTRUSTED",
  ) {
    super(message);
    this.name = "CertificateRefused";
  }
}

/// Represents a refused CONNECT tunnel or an unsupported proxy scheme.
/// A refused tunnel matches hyper-util's `TunnelError`.
export class ProxyTunnelError extends Error {
  readonly code = "ERR_PROXY_TUNNEL";

  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ProxyTunnelError";
  }
}

/// How one Agent opens connections.
export interface ConnectOptions {
  /// Name lookup, TCP, the proxy tunnel and the TLS handshake together.
  connectTimeoutMs?: number | undefined;
  /// Extra trusted roots (PEM or DER), added to the platform's.
  ca?: (string | Buffer)[] | undefined;
  /// Lower-case hex SHA-256 of the one leaf certificate to accept, whatever its name, issuer or dates.
  pinned?: string | undefined;
  acceptInvalidCerts?: boolean | undefined;
  /// Idle connections kept per origin; 0 closes each connection after its exchange.
  poolMaxIdlePerHost?: number | undefined;
  /// Name resolution for direct connections, as `net.connect`'s `lookup`.
  lookup?: net.LookupFunction | undefined;
  /// The `http://` or `https://` proxy every connection goes through.
  proxy?: string | undefined;
}

function listOf(read: () => string[]): string[] {
  try {
    return read();
  } catch {
    return [];
  }
}

/// A root as PEM: `ca` takes PEM text, so a DER certificate is converted.
function pem(cert: string | Buffer): string | Buffer {
  return typeof cert === "string" || cert.subarray(0, 10).toString("latin1").startsWith("-----") ? cert : new X509Certificate(cert).toString();
}

let platformRoots: string[] | undefined;
let platformContext: tls.SecureContext | undefined;

/// The trusted roots: the system store (else the bundled roots) and `NODE_EXTRA_CA_CERTS`, then `extra`.
function trust(extra: (string | Buffer)[]): tls.SecureContext {
  if (platformRoots === undefined) {
    const system = listOf(() => tls.getCACertificates("system"));
    platformRoots = [...(system.length > 0 ? system : tls.rootCertificates), ...listOf(() => tls.getCACertificates("extra"))];
  }
  if (extra.length > 0) return tls.createSecureContext({ ca: [...platformRoots, ...extra.map(pem)], sigalgs: WEBPKI_SIGALGS });
  platformContext ??= tls.createSecureContext({ ca: platformRoots, sigalgs: WEBPKI_SIGALGS });
  return platformContext;
}

/// Returns a pin or webpki rejection for the socket's leaf.
/// Returns `undefined` when the TLS library's verdict is sufficient.
function refusal(socket: tls.TLSSocket, o: ConnectOptions): Error | undefined {
  const raw = socket.getPeerCertificate().raw;
  if (o.pinned !== undefined) {
    if (raw === undefined || createHash("sha256").update(raw).digest("hex") !== o.pinned) return new PinMismatch();
    // As v0.2.5's pinned verifiers: the pin alone for the certificate, ring's algorithms for the handshake signature.
    return webpkiLeafKeyRefusal(raw);
  }
  if (o.acceptInvalidCerts === true || raw === undefined) return undefined;
  return webpkiLeafRefusal(raw) ?? webpkiChainRefusal(peerChain(socket));
}

/// Identifies a server leaf accepted by the TLS library but rejected by webpki.
/// A CA leaf and a leaf without subjectAltName are rejected.
/// Setup's ACME client uses this check because another library validates its certificates.
export function webpkiLeafRefusal(raw: Uint8Array): CertificateRefused | undefined {
  const leaf = new X509Certificate(raw);
  if (leaf.ca) return new CertificateRefused("invalid peer certificate: CA certificate used as end entity", "ERR_TLS_CERT_CA_USED_AS_END_ENTITY");
  if (leaf.subjectAltName === undefined) return new CertificateRefused("invalid peer certificate: no subjectAltName", "ERR_TLS_CERT_NO_SUBJECT_ALT_NAME");
  return undefined;
}

type Args = http.ClientRequestArgs & tls.ConnectionOptions & { [SIGNAL]?: AbortSignal | undefined };
type Done = (error: Error | null, socket: Duplex) => void;
/// The Agent's own `createConnection`: a direct socket, or the proxy tunnel when the Agent has a proxy.
type Base = (args: Args, done?: Done) => Duplex | null | undefined;

/// Opens a connection within the configured timeout and abort signal.
/// The Agent receives it only after connection and certificate checks succeed.
/// Opening failures become connect errors with status `503 service_starting`.
function connect(o: ConnectOptions, secure: boolean, base: Base, args: Args, done: Done): void {
  const sockets: Duplex[] = [];
  const signal = args[SIGNAL];
  let settled = false;
  const finish = (failure: Error | null, socket?: Duplex): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    let error = failure;
    if (error === null && socket !== undefined && secure) {
      error = refusal(socket as tls.TLSSocket, o) ?? null;
      // An https proxy's own certificate gets webpki's refusals too, before the tunnel carries a request byte.
      const toProxy = sockets[0];
      if (error === null && o.pinned === undefined && toProxy instanceof tls.TLSSocket) error = refusal(toProxy, { acceptInvalidCerts: o.acceptInvalidCerts }) ?? null;
    }
    if (error === null && socket !== undefined) {
      done(null, socket);
      return;
    }
    for (const opened of [...sockets, socket]) opened?.destroy();
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ERR_PROXY_TUNNEL" && !(error instanceof ProxyTunnelError)) error = new ProxyTunnelError(String(error?.message), error);
    done(markConnectError(error ?? new Error("connection closed")), socket ?? new net.Socket());
  };
  const onAbort = (): void => finish(signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason)));
  const host = String(args.host ?? "localhost");
  const limit = o.connectTimeoutMs;
  const timer = limit === undefined ? undefined : setTimeout(() => finish(new ConnectTimeout(`${host}:${args.port}`)), limit);
  if (signal?.aborted === true) {
    onAbort();
    return;
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  if (!secure) {
    // The Agent's own TCP connection, to the host or to its proxy.
    const socket = base(args);
    if (socket === null || socket === undefined) return finish(new Error("no connection"));
    sockets.push(socket);
    socket.once("error", finish);
    socket.once("connect", () => finish(null, socket));
    return;
  }
  if (o.proxy !== undefined) {
    // The Agent's CONNECT tunnel through the proxy, then TLS to the destination inside it.
    const socket = base(args, (error, tunneled) => finish(error, tunneled));
    if (socket !== null && socket !== undefined) sockets.push(socket);
    return;
  }
  // TLS uses a dedicated socket, so closing it during the handshake closes the TCP connection too.
  const raw = net.connect({ host, port: Number(args.port), ...(o.lookup === undefined ? {} : { lookup: o.lookup }) });
  raw.setNoDelay(true);
  raw.setKeepAlive(true, TCP_KEEPALIVE_MS);
  sockets.push(raw);
  raw.once("error", finish);
  const servername = net.isIP(host) === 0 ? host : undefined;
  const socket = tls.connect({ ...args, socket: raw, servername });
  socket.once("error", finish);
  socket.once("secureConnect", () => finish(null, socket));
}

function agentOptions(o: ConnectOptions): http.AgentOptions & { proxyEnv?: Record<string, string> } {
  return {
    keepAlive: o.poolMaxIdlePerHost !== 0,
    keepAliveMsecs: TCP_KEEPALIVE_MS,
    timeout: POOL_IDLE_TIMEOUT_MS,
    maxFreeSockets: o.poolMaxIdlePerHost || Number.POSITIVE_INFINITY,
    scheduling: "lifo",
    ...(o.proxy === undefined ? {} : { proxyEnv: { HTTP_PROXY: o.proxy, HTTPS_PROXY: o.proxy } }),
  };
}

/// The pool of plain HTTP connections of one client and proxy.
export class PlainAgent extends http.Agent {
  readonly #o: ConnectOptions;

  constructor(o: ConnectOptions) {
    super({ ...agentOptions(o), ...(o.lookup === undefined ? {} : { lookup: o.lookup }) });
    this.#o = o;
  }

  override createConnection(args: Args, done?: Done): Duplex | null | undefined {
    const base: Base = (a, d) => super.createConnection(a, d);
    if (done !== undefined) connect(this.#o, false, base, args, done);
    return undefined;
  }
}

/// The pool of HTTPS connections of one client and proxy.
export class SecureAgent extends https.Agent {
  readonly #o: ConnectOptions;

  constructor(o: ConnectOptions) {
    const insecure = o.pinned !== undefined || o.acceptInvalidCerts === true;
    super({
      ...agentOptions(o),
      ALPNProtocols: ["http/1.1"],
      // v0.2.5 reqwest disabled built-in verification only for a pin or `danger_accept_invalid_certs`.
      // Otherwise, trust uses the platform roots and webpki's additional refusals.
      rejectUnauthorized: !insecure,
      ...(insecure ? {} : { secureContext: trust(o.ca ?? []) }),
      // The handshake signature schemes rustls offered: ring's when it verified (the platform's secure context carries
      // them too), reqwest's `NoVerifier` list for `danger_accept_invalid_certs`.
      ...(o.pinned !== undefined ? { sigalgs: WEBPKI_SIGALGS } : o.acceptInvalidCerts === true ? { sigalgs: ANY_SIGALGS } : {}),
    });
    this.#o = o;
  }

  override createConnection(args: Args, done?: Done): Duplex | null | undefined {
    const base: Base = (a, d) => super.createConnection(a, d);
    if (done !== undefined) connect(this.#o, true, base, args, done);
    return undefined;
  }
}

/// Returns the server's leaf certificate as DER.
/// The TLS handshake accepts any certificate and uses the environment's proxy.
/// The connection closes after the handshake, before any request bytes are sent.
/// Returns `undefined` for a non-HTTPS URL or a server that presents no certificate.
export function captureLeafCertificate(
  url: string | URL,
  options: { timeoutMs?: number; connectTimeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Uint8Array | undefined> {
  const target = new URL(url);
  if (target.protocol !== "https:") return Promise.resolve(undefined);
  const host = target.hostname.startsWith("[") ? target.hostname.slice(1, -1) : target.hostname;
  const agent = new SecureAgent({
    acceptInvalidCerts: true,
    poolMaxIdlePerHost: 0,
    connectTimeoutMs: options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
    proxy: new Proxies().intercept(target),
  });
  const signals = [options.signal, options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs)];
  const signal = AbortSignal.any(signals.filter((s): s is AbortSignal => s !== undefined));
  return new Promise((resolve, reject) => {
    // The v0.2.5 capture read the leaf without trusting it.
    // The pin is checked before any request byte is sent.
    // ring's handshake signature schemes, as v0.2.5's capturing verifier offered them.
    const args: Args = { host, port: Number(target.port || 443), rejectUnauthorized: false, ALPNProtocols: ["http/1.1"], sigalgs: WEBPKI_SIGALGS, [SIGNAL]: signal };
    if (net.isIP(host) === 0) args.servername = host;
    agent.createConnection(args, (error, socket) => {
      agent.destroy();
      if (error !== null) {
        reject(error);
        return;
      }
      const raw = (socket as tls.TLSSocket).getPeerCertificate().raw;
      socket.destroy();
      resolve(raw === undefined ? undefined : new Uint8Array(raw));
    });
  });
}
