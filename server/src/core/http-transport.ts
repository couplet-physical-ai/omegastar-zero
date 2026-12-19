//! One HTTP/1.1 exchange as hyper 1.x (under reqwest 0.13.5) sent it: header names lower-case in the order they
//! were added, `host` after them, then `content-length` for a body of known size (none for an empty one) or
//! `transfer-encoding: chunked` for a stream, and no `connection` header. Connections are kept per origin and
//! reused, as hyper's pool does. Built on `node:http`, which writes header names as given; Bun's `fetch` adds
//! `User-Agent`, `Accept-Encoding` and `Connection` and title-cases names.

import { createHash, X509Certificate } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";

import { markConnectError } from "./error.ts";
import type { Intercept } from "./http-proxy.ts";

/// How long an idle pooled connection stays open, as hyper's `pool_idle_timeout` (90 s).
export const POOL_IDLE_TIMEOUT_MS = 90_000;
/// TCP keepalive idle time of new connections, as reqwest's `tcp_keepalive` (15 s).
const TCP_KEEPALIVE_MS = 15_000;
/// Largest response head hyper reads: its default read buffer (`8192 + 4096 * 100` bytes).
const MAX_HEADER_BYTES = 8192 + 4096 * 100;

/// Request headers in sending order: each lower-case name once, with its values (`http::HeaderMap`).
export type HeaderGroups = Map<string, string[]>;

/// A request body: none, bytes of known length, or a stream of unknown length.
export type SendBody =
  | { kind: "none" }
  | { kind: "bytes"; data: Uint8Array }
  | { kind: "stream"; stream: ReadableStream<Uint8Array> };

/// A connection that did not open within the connect timeout, as reqwest's connect error.
export class ConnectTimeout extends Error {
  readonly code = "ConnectionTimeout";

  constructor(origin: string) {
    super(`connection to ${origin} timed out`);
    this.name = "ConnectTimeout";
  }
}

/// A verified server certificate webpki (rustls' verifier in v0.2.5) refused although BoringSSL accepts it: a CA
/// certificate used as the server's own, or a leaf without subjectAltName (webpki never falls back to the CN).
export class CertificateRefused extends Error {
  constructor(
    message: string,
    readonly code: "ERR_TLS_CERT_CA_USED_AS_END_ENTITY" | "ERR_TLS_CERT_NO_SUBJECT_ALT_NAME",
  ) {
    super(message);
    this.name = "CertificateRefused";
  }
}

/// The refusal webpki adds to BoringSSL's verdict for `socket`'s leaf, checked before any request byte is written.
function webpkiRefusal(socket: tls.TLSSocket): CertificateRefused | undefined {
  const raw = socket.getPeerCertificate().raw;
  if (raw === undefined) return undefined;
  const leaf = new X509Certificate(raw);
  if (leaf.ca) return new CertificateRefused("invalid peer certificate: CA certificate used as end entity", "ERR_TLS_CERT_CA_USED_AS_END_ENTITY");
  if (leaf.subjectAltName === undefined) {
    return new CertificateRefused("invalid peer certificate: no subjectAltName", "ERR_TLS_CERT_NO_SUBJECT_ALT_NAME");
  }
  return undefined;
}

/// A server certificate whose SHA-256 is not the pinned one.
export class PinMismatch extends Error {
  readonly code = "ERR_TLS_CERT_PIN_MISMATCH";

  constructor() {
    super("invalid peer certificate: ApplicationVerificationFailure");
    this.name = "PinMismatch";
  }
}

/// A proxy that would not open a tunnel, as hyper-util's `TunnelError`. Its code is the one Bun gives a socket
/// that cannot open, so callers count it as a connect failure, as reqwest's `is_connect` does.
export class ProxyTunnelError extends Error {
  readonly code = "FailedToOpenSocket";

  constructor(reason: string) {
    super(`tunnel error: ${reason}`);
    this.name = "ProxyTunnelError";
  }
}

/// How connections open: the connect timeout (DNS, TCP and TLS together), the trusted roots and the pin.
export interface TransportOptions {
  connectTimeoutMs?: number | undefined;
  /// Extra trusted roots (PEM or DER), added to the platform's.
  ca?: (string | Buffer)[] | undefined;
  /// Lower-case hex SHA-256 of the one leaf certificate to accept, whatever its name or issuer.
  pinned?: string | undefined;
  acceptInvalidCerts?: boolean | undefined;
  /// Idle connections kept per origin; 0 closes each connection after its exchange.
  poolMaxIdlePerHost?: number | undefined;
  /// Name resolution for the connection, as `net.connect`'s `lookup`.
  lookup?: net.LookupFunction | undefined;
  /// The User-Agent a proxy's CONNECT request carries, as reqwest's connector sends it.
  userAgent?: string | undefined;
}

let platformRoots: string[] | undefined;

/// The platform's trusted roots, as reqwest's platform verifier uses them; the bundled roots when the platform
/// has none Bun can read.
function roots(): string[] {
  if (platformRoots === undefined) {
    let system: string[] = [];
    try {
      system = tls.getCACertificates("system");
    } catch {
      system = [];
    }
    platformRoots = system.length > 0 ? system : [...tls.rootCertificates];
  }
  return platformRoots;
}

/// A root as PEM: `ca` takes PEM text, so a DER certificate is converted.
function pemOf(cert: string | Buffer): string | Buffer {
  if (typeof cert === "string" || cert.subarray(0, 10).toString("latin1").startsWith("-----")) return cert;
  return new X509Certificate(cert).toString();
}

let platformContext: tls.SecureContext | undefined;

/// The TLS settings trusting the platform's roots and `extra`; one shared context when there is nothing extra.
function trustContext(extra: (string | Buffer)[]): tls.SecureContext {
  if (extra.length > 0) return tls.createSecureContext({ ca: [...roots(), ...extra.map(pemOf)] });
  platformContext ??= tls.createSecureContext({ ca: roots() });
  return platformContext;
}

type Callback = (error: Error | null, stream: Duplex) => void;

/// Request options with the proxy a https destination tunnels through.
type ConnectArgs = http.ClientRequestArgs & { tunnel?: Intercept };

/// A TCP connection, or TLS when `secure`: SNI for names only, ALPN `http/1.1`, the client's trust settings.
function open(
  options: TransportOptions,
  target: { host: string; port: number; secure: boolean; socket?: net.Socket },
  context: () => tls.SecureContext | undefined,
): net.Socket {
  if (!target.secure) {
    const settings: net.TcpSocketConnectOpts = { host: target.host, port: target.port };
    if (options.lookup !== undefined) settings.lookup = options.lookup;
    const socket = net.connect(settings);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, TCP_KEEPALIVE_MS);
    return socket;
  }
  const insecure = options.pinned !== undefined || options.acceptInvalidCerts === true;
  const settings: tls.ConnectionOptions & net.TcpSocketConnectOpts = {
    host: target.host,
    port: target.port,
    ALPNProtocols: ["http/1.1"],
    rejectUnauthorized: !insecure,
  };
  if (target.socket !== undefined) settings.socket = target.socket;
  if (net.isIP(target.host) === 0) settings.servername = target.host;
  const secureContext = context();
  if (secureContext !== undefined) settings.secureContext = secureContext;
  if (options.lookup !== undefined) settings.lookup = options.lookup;
  const socket = tls.connect(settings);
  if (target.socket === undefined) {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, TCP_KEEPALIVE_MS);
  }
  return socket;
}

/// hyper-util's `Tunnel`: `CONNECT host:port` with `Host`, the User-Agent and the proxy's credentials, then
/// waits for the proxy's answer head; 200 opens the tunnel.
function tunnel(socket: net.Socket, host: string, port: number, proxy: Intercept, userAgent: string | undefined): Promise<void> {
  let head = `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n`;
  if (userAgent !== undefined) {
    head += `user-agent: ${userAgent}\r\n`;
    if (proxy.basicAuth !== undefined) head += `proxy-authorization: ${proxy.basicAuth}\r\n`;
  } else if (proxy.basicAuth !== undefined) {
    head += `Proxy-Authorization: ${proxy.basicAuth}\r\n`;
  }
  head += "\r\n";
  return new Promise<void>((resolve, reject) => {
    let answer = Buffer.alloc(0);
    const done = (error?: Error): void => {
      socket.off("data", onData);
      socket.off("end", onEnd);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onEnd = (): void => done(new ProxyTunnelError("unexpected end of file"));
    const onData = (chunk: Buffer): void => {
      answer = Buffer.concat([answer, chunk]);
      const end = answer.indexOf("\r\n\r\n");
      if (end < 0) {
        if (answer.length >= 8192) done(new ProxyTunnelError("proxy headers too long"));
        return;
      }
      if (end + 4 < answer.length) socket.unshift(answer.subarray(end + 4));
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(answer.toString("latin1"))?.[1];
      if (status === "200") done();
      else done(new ProxyTunnelError(status === "407" ? "proxy authorization required" : "unsuccessful"));
    };
    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.write(head);
  });
}

/// Opens sockets for one agent: the connect timeout runs from the start of name resolution to the end of the
/// TLS handshake (through a proxy tunnel when there is one), and a pinned certificate is checked before the
/// socket carries a request.
function connector(options: TransportOptions, secure: boolean, context: () => tls.SecureContext | undefined) {
  return (args: ConnectArgs, done: Callback): void => {
    const host = String(args.host ?? "localhost");
    const port = Number(args.port);
    const proxy = args.tunnel;
    let socket: net.Socket | undefined;
    let settled = false;
    const finish = (error: Error | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (error !== null) {
        socket?.destroy();
        done(markConnectError(error), socket ?? new net.Socket());
      } else if (socket !== undefined) {
        socket.off("error", finish);
        done(null, socket);
      }
    };
    const timer =
      options.connectTimeoutMs === undefined
        ? undefined
        : setTimeout(() => finish(new ConnectTimeout(`${host}:${port}`)), options.connectTimeoutMs);
    const secured = (tlsSocket: net.Socket): void => {
      if (options.pinned !== undefined) {
        const raw = (tlsSocket as tls.TLSSocket).getPeerCertificate().raw;
        const seen = raw === undefined ? "" : createHash("sha256").update(raw).digest("hex");
        if (seen !== options.pinned) {
          finish(new PinMismatch());
          return;
        }
      } else if (options.acceptInvalidCerts !== true) {
        // Verified by BoringSSL; add webpki's stricter refusals (security parity with v0.2.5).
        const refused = webpkiRefusal(tlsSocket as tls.TLSSocket);
        if (refused !== undefined) {
          finish(refused);
          return;
        }
      }
      finish(null);
    };
    if (proxy === undefined) {
      socket = open(options, { host, port, secure }, context);
      socket.once("error", finish);
      socket.once(secure ? "secureConnect" : "connect", () => (secure ? secured(socket as net.Socket) : finish(null)));
      return;
    }
    const toProxy = proxy.protocol === "https:";
    const raw = open(options, { host: proxy.host, port: proxy.port, secure: toProxy }, context);
    socket = raw;
    raw.once("error", finish);
    raw.once(toProxy ? "secureConnect" : "connect", () => {
      if (toProxy && options.pinned === undefined && options.acceptInvalidCerts !== true) {
        const refused = webpkiRefusal(raw as tls.TLSSocket);
        if (refused !== undefined) {
          finish(refused);
          return;
        }
      }
      const named = net.isIP(host) === 6 ? `[${host}]` : host;
      tunnel(raw, named, port, proxy, options.userAgent).then(
        () => {
          if (settled) return;
          const inner = open(options, { host, port, secure: true, socket: raw }, context);
          socket = inner;
          inner.once("error", finish);
          inner.once("secureConnect", () => secured(inner));
        },
        (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))),
      );
    });
  };
}

class PlainAgent extends http.Agent {
  readonly #open: (args: ConnectArgs, done: Callback) => void;

  readonly #keep: boolean;

  constructor(options: TransportOptions) {
    super(agentOptions(options));
    this.#keep = options.poolMaxIdlePerHost !== 0;
    this.#open = connector(options, false, () => undefined);
  }

  override keepSocketAlive(socket: Duplex): boolean {
    if (!this.#keep) return false;
    super.keepSocketAlive(socket);
    return true;
  }

  override createConnection(args: http.ClientRequestArgs, done?: Callback): Duplex | null | undefined {
    if (done !== undefined) this.#open(args, done);
    return undefined;
  }
}

class SecureAgent extends https.Agent {
  readonly #open: (args: ConnectArgs, done: Callback) => void;
  readonly #keep: boolean;

  constructor(options: TransportOptions) {
    super(agentOptions(options));
    let context: tls.SecureContext | undefined;
    const secureContext = (): tls.SecureContext => {
      context ??= trustContext(options.ca ?? []);
      return context;
    };
    this.#keep = options.poolMaxIdlePerHost !== 0;
    this.#open = connector(options, true, secureContext);
  }

  override keepSocketAlive(socket: Duplex): boolean {
    if (!this.#keep) return false;
    super.keepSocketAlive(socket);
    return true;
  }

  override createConnection(args: http.ClientRequestArgs, done?: Callback): Duplex | null | undefined {
    if (done !== undefined) this.#open(args, done);
    return undefined;
  }
}

function agentOptions(options: TransportOptions): http.AgentOptions {
  return {
    keepAlive: true,
    keepAliveMsecs: TCP_KEEPALIVE_MS,
    timeout: POOL_IDLE_TIMEOUT_MS,
    // Node reads 0 as its default of 256; `keepSocketAlive` handles 0.
    maxFreeSockets: options.poolMaxIdlePerHost || Number.POSITIVE_INFINITY,
    scheduling: "lifo",
  };
}

/// Response bodies nobody read before dropping the response: their connection closes, as hyper's does.
const unread = new FinalizationRegistry<http.IncomingMessage>((response) => {
  if (!response.complete) response.destroy();
});

/// Statuses whose response has no body.
function bodiless(method: string, status: number): boolean {
  return method === "HEAD" || status === 204 || status === 304 || (status >= 100 && status < 200);
}

/// The pool and sockets of one client.
export class Transport {
  readonly #plain: PlainAgent;
  readonly #secure: SecureAgent;

  constructor(options: TransportOptions) {
    this.#plain = new PlainAgent(options);
    this.#secure = new SecureAgent(options);
  }

  /// Closes every pooled connection.
  close(): void {
    this.#plain.destroy();
    this.#secure.destroy();
  }

  /// Sends one request and resolves with the response once its head arrived; the body streams after.
  /// `signal` aborts the exchange, body included, and the promise or body rejects with its reason.
  /// `proxy` is where the request goes instead: an `http` destination is asked of the proxy in absolute form, an
  /// `https` one through a CONNECT tunnel.
  send(
    url: URL,
    method: string,
    groups: HeaderGroups,
    body: SendBody,
    signal: AbortSignal,
    proxy?: Intercept,
  ): Promise<Response> {
    const headers = wireHeaders(url, groups, body);
    return new Promise<Response>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      if (proxy !== undefined && proxy.protocol !== "http:" && proxy.protocol !== "https:") {
        reject(new ProxyTunnelError(`${proxy.protocol.slice(0, -1)} proxies are not supported`));
        return;
      }
      const secure = url.protocol === "https:";
      const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
      const port = Number(url.port || (secure ? 443 : 80));
      const options: http.RequestOptions & { tunnel?: Intercept } = {
        host,
        port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: Object.fromEntries([...headers].map(([name, values]) => [name, values.length === 1 ? values[0] : values])),
        agent: secure ? this.#secure : this.#plain,
        setHost: false,
        maxHeaderSize: MAX_HEADER_BYTES,
      };
      if (proxy !== undefined && secure) options.tunnel = proxy;
      if (proxy !== undefined && !secure) {
        options.host = proxy.host;
        options.port = proxy.port;
        options.path = `${url.protocol}//${url.host}${url.pathname}${url.search}`;
        options.agent = proxy.protocol === "https:" ? this.#secure : this.#plain;
      }
      const request = (options.agent === this.#secure ? https : http).request(options);
      request.removeHeader("connection");
      if (!headers.has("content-length") && !headers.has("transfer-encoding")) {
        request.removeHeader("content-length");
        request.removeHeader("transfer-encoding");
      }
      let settled = false;
      let incoming: http.IncomingMessage | undefined;
      const onAbort = (): void => {
        const reason: unknown = signal.reason;
        if (incoming !== undefined) incoming.destroy(reason instanceof Error ? reason : new Error(String(reason)));
        request.destroy();
        if (!settled) {
          settled = true;
          reject(reason);
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const release = (): void => signal.removeEventListener("abort", onAbort);
      request.on("error", (error) => {
        if (settled) return;
        settled = true;
        release();
        reject(error);
      });
      request.on("response", (response) => {
        incoming = response;
        if (settled) {
          response.destroy();
          return;
        }
        settled = true;
        try {
          resolve(toResponse(url, method, response, release));
        } catch (error) {
          response.destroy();
          release();
          reject(error);
        }
      });
      writeBody(request, body);
    });
  }
}

/// The headers on the wire: the request's, `host` unless given, then the length or chunked framing hyper adds.
function wireHeaders(url: URL, groups: HeaderGroups, body: SendBody): HeaderGroups {
  const headers: HeaderGroups = new Map(groups);
  if (!headers.has("host")) headers.set("host", [url.host]);
  if (!headers.has("content-length") && !headers.has("transfer-encoding")) {
    if (body.kind === "bytes" && body.data.byteLength > 0) headers.set("content-length", [String(body.data.byteLength)]);
    else if (body.kind === "stream") headers.set("transfer-encoding", ["chunked"]);
  }
  return headers;
}

function writeBody(request: http.ClientRequest, body: SendBody): void {
  if (body.kind === "none") {
    request.end();
    return;
  }
  if (body.kind === "bytes") {
    request.end(body.data.byteLength === 0 ? undefined : body.data);
    return;
  }
  void pump(request, body.stream);
}

/// Writes a stream body chunk by chunk, waiting for the socket to drain.
async function pump(request: http.ClientRequest, stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (request.destroyed) return;
      if (value.byteLength > 0 && !request.write(value)) {
        await new Promise<void>((resolve) => {
          const go = (): void => {
            request.off("drain", go);
            request.off("close", go);
            resolve();
          };
          request.on("drain", go);
          request.on("close", go);
        });
      }
    }
    request.end();
  } catch (error) {
    request.destroy(error instanceof Error ? error : new Error(String(error)));
  } finally {
    reader.releaseLock();
  }
}

/// A WHATWG response over the incoming message: headers in the order received, the body streamed as it
/// arrives, undecoded (no content-encoding is undone), and an error on the body when the connection ends early.
function toResponse(url: URL, method: string, incoming: http.IncomingMessage, release: () => void): Response {
  const status = incoming.statusCode ?? 0;
  const headers = new Headers();
  const raw = incoming.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) headers.append(raw[i] ?? "", raw[i + 1] ?? "");
  let body: ReadableStream<Uint8Array> | null = null;
  if (bodiless(method, status)) {
    incoming.resume();
    incoming.once("end", release);
    incoming.once("close", release);
  } else if (incoming.headers["content-length"] === "0") {
    incoming.resume();
    incoming.once("end", release);
    incoming.once("close", release);
    body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
  } else {
    body = streamOf(incoming, release);
  }
  const response = new Response(body, { status, statusText: incoming.statusMessage ?? "", headers });
  Object.defineProperty(response, "url", { value: url.href });
  if (body !== null && !incoming.complete) unread.register(response, incoming);
  return response;
}

function streamOf(incoming: http.IncomingMessage, release: () => void): ReadableStream<Uint8Array> {
  let finished = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const fail = (error: Error): void => {
        if (finished) return;
        finished = true;
        release();
        controller.error(error);
      };
      incoming.on("data", (chunk: Buffer) => {
        if (finished) return;
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        if ((controller.desiredSize ?? 0) <= 0) incoming.pause();
      });
      incoming.on("end", () => {
        if (finished) return;
        if (!incoming.complete) {
          fail(new Error("aborted"));
          return;
        }
        finished = true;
        release();
        controller.close();
      });
      incoming.on("error", fail);
      incoming.on("close", () => {
        if (!incoming.complete) fail(Object.assign(new Error("aborted"), { code: "ECONNRESET" }));
      });
    },
    pull() {
      incoming.resume();
    },
    cancel() {
      finished = true;
      release();
      incoming.destroy();
    },
  });
}
