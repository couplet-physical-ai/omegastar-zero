//! Shared reverse-proxy transport for HTTP/1.1 and WebSocket connections.
//! `node:http` handles one HTTP exchange per connection.
//! The service side of WebSockets uses the npm `ws` client or its `Receiver` and `Sender` on switched sockets.
//!
//! The transport preserves hyper's `client::conn::http1` behavior.
//! Request heads pass through unchanged, with no headers added by `node:http`.
//! [`setLength`] preserves hyper body framing.
//! Connect and response-head reads have timeouts; body reads do not.
//!
//! Backpressure applies in both directions.
//! Response-body reading starts with the response head.
//! Bytes before a broken chunk or after the body still reach the caller.
//!
//! A refused upgrade returns the service's response.
//! Bun's `import "ws"` loads a stand-in without `Receiver` or `unexpected-response`.
//! `npm-ws` aliases npm `ws`.

import http, { type ClientRequest, type ClientRequestArgs, type IncomingMessage } from "node:http";
import net from "node:net";
import { type Duplex, pipeline, Readable, Writable } from "node:stream";

import WebSocket from "npm-ws";

export { WebSocket };
export { Receiver, Sender } from "npm-ws";

// ws exports `Receiver` and `Sender` from its package root; @types/ws 8.18.2 does not declare them.
declare module "npm-ws" {
  export class Receiver extends Writable {
    constructor(options?: { isServer?: boolean; maxPayload?: number });
    on(event: "message", listener: (data: Buffer, isBinary: boolean) => void): this;
    on(event: "ping" | "pong", listener: (data: Buffer) => void): this;
    on(event: "conclude", listener: (code: number, reason: Buffer) => void): this;
    on(event: "error", listener: (error: Error) => void): this;
    on(event: string | symbol, listener: (...args: unknown[]) => void): this;
  }
  export type SenderCallback = (error?: Error | null) => void;
  export class Sender {
    constructor(socket: Duplex);
    // `compress` only `false`: ws throws on `true` when no extension was negotiated.
    send(data: string | Uint8Array | Blob, options: { binary: boolean; fin: boolean; mask: boolean; compress?: false }, cb?: SenderCallback): void;
    ping(data: Uint8Array, mask: boolean, cb?: SenderCallback): void;
    pong(data: Uint8Array, mask: boolean, cb?: SenderCallback): void;
    close(code: number | undefined, reason: string | Uint8Array | undefined, mask: boolean, cb?: SenderCallback): void;
  }
}

/// The largest answer head: node:http then keeps or refuses the heads hyper did (hyper's real limit was 490-500 KiB).
export const MAX_HEADER_SIZE = 480 * 1024;

/// Failure categories mapped by callers to their response statuses.
/// `request` means `node:http` or `ws` rejected the method, target, or a header.
/// `gone` means the caller's signal aborted.
export type ExchangeErrorKind = "connect" | "timeout" | "http" | "request" | "gone";

export class ExchangeError extends Error {
  constructor(
    readonly kind: ExchangeErrorKind,
    cause: unknown,
    /// For `http`: no byte of the request reached the connection, so the service saw nothing of it.
    readonly unsent = false,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ExchangeError";
  }
}

/// How long [`dial`] waits before it tries the addresses once more, and a proxy before it sends a request again.
/// A service whose pod is being replaced refuses or resets connections for a moment,
/// until the cluster's routes lead to the new pod.
export const RETRY_WAIT_MS = 500;

/// Methods a proxy may send again after the connection broke before an answer (RFC 9110 §9.2.2).
const IDEMPOTENT = new Set(["GET", "HEAD", "OPTIONS", "TRACE", "PUT", "DELETE"]);

/// Errors of a connection the service dropped, as opposed to an answer it sent that cannot be read.
const DROPPED = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED"]);

/// Whether a request that failed with `error` before its answer may go once more on a new connection.
/// Only a body held in memory can go again, and only when nothing of the request was written,
/// or when the method is idempotent and the service dropped the connection.
/// A request that may have reached the service is never sent twice otherwise.
export function sendAgain(error: unknown, method: string, body: OutBody): boolean {
  if (!(error instanceof ExchangeError) || error.kind !== "http" || body.kind === "stream") return false;
  if (error.unsent) return true;
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return IDEMPOTENT.has(method.toUpperCase()) && typeof code === "string" && DROPPED.has(code);
}

/// Resolves after `ms`, or when `stop` aborts first; answers whether the time ran out.
export function pause(ms: number, stop: AbortSignal): Promise<boolean> {
  if (stop.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      stop.removeEventListener("abort", done);
      resolve(true);
    }, ms);
    stop.addEventListener("abort", done, { once: true });
  });
}

/// A TCP connection to `port` on each of `hosts` in turn, `connectMs` for all of them (as hyper's connector):
/// `timeout`, `gone`, or `connect` with the last address's error.
/// When every address fails, it waits [`RETRY_WAIT_MS`] and tries them once more, within the same `connectMs`.
export async function dial(
  hosts: readonly string[],
  port: number,
  connectMs: number,
  signal?: AbortSignal,
  retryMs = RETRY_WAIT_MS,
): Promise<net.Socket> {
  // A timer cleared when dialing ends: one per request would otherwise wait out `connectMs` after every connection.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), connectMs);
  const stop = signal === undefined ? deadline.signal : AbortSignal.any([deadline.signal, signal]);
  const why = (): ExchangeError =>
    signal?.aborted === true ? new ExchangeError("gone", "the caller went away") : new ExchangeError("timeout", "connect timeout");
  let last: unknown;
  try {
    for (let round = 0; round < 2; round += 1) {
      if (round === 1 && (hosts.length === 0 || !(await pause(retryMs, stop)))) break;
      const socket = await dialOnce(hosts, port, stop, why, (error) => {
        last = error;
      });
      if (socket !== undefined) return socket;
    }
    if (stop.aborted) throw why();
    throw new ExchangeError("connect", last ?? new Error("could not resolve to any addresses"));
  } finally {
    clearTimeout(timer);
  }
}

/// One try of every address in turn: the first connection, or none with each address's error passed to `failed`.
async function dialOnce(
  hosts: readonly string[],
  port: number,
  stop: AbortSignal,
  why: () => ExchangeError,
  failed: (error: unknown) => void,
): Promise<net.Socket | undefined> {
  for (const host of hosts) {
    if (stop.aborted) throw why();
    try {
      return await new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect({ host, port });
        const abort = (): void => {
          socket.destroy();
          reject(why());
        };
        stop.addEventListener("abort", abort, { once: true });
        socket.once("connect", () => {
          stop.removeEventListener("abort", abort);
          socket.removeAllListeners("error");
          socket.on("error", () => undefined); // heard by node:http or ws once they take the socket
          socket.setNoDelay(true);
          resolve(socket);
        });
        socket.once("error", (error) => {
          stop.removeEventListener("abort", abort);
          socket.destroy();
          reject(error);
        });
      });
    } catch (error) {
      if (error instanceof ExchangeError) throw error;
      failed(error);
    }
  }
  return undefined;
}

export type OutBody =
  | { kind: "none" }
  | { kind: "bytes"; bytes: Uint8Array }
  | { kind: "stream"; stream: ReadableStream<Uint8Array> };

const NO_BODY: OutBody = { kind: "none" };
const isLength = ([name]: readonly [string, string]): boolean => name.toLowerCase() === "content-length";

/// Implements hyper's `Client::set_length` when the request lacks `Transfer-Encoding`.
/// Empty bodies omit `Content-Length`; valid lengths remain unchanged.
/// Byte bodies use their byte length.
/// Streams use chunked framing except for GET, HEAD, and CONNECT, which omit the body.
export function setLength(method: string, headers: [string, string][], body: OutBody): OutBody {
  if (body.kind === "none" || (body.kind === "bytes" && body.bytes.length === 0)) return NO_BODY;
  // `content_length_parse_all_values`: every value, comma-separated ones too, the same digits.
  const values = new Set(headers.filter(isLength).flatMap(([, v]) => v.split(",").map((part) => part.trim())));
  if (values.size === 1 && /^[0-9]{1,19}$/.test([...values][0] ?? "")) return body;
  if (body.kind === "stream" && (method === "GET" || method === "HEAD" || method === "CONNECT")) return NO_BODY;
  const at = headers.findIndex(isLength);
  for (let i = headers.length - 1; i > at; i -= 1) if (isLength(headers[i] ?? ["", ""])) headers.splice(i, 1);
  const framing: [string, string] =
    body.kind === "stream" ? ["transfer-encoding", "chunked"] : ["content-length", String(body.bytes.length)];
  if (at !== -1 && body.kind === "bytes") {
    headers[at] = framing;
  } else {
    if (at !== -1) headers.splice(at, 1);
    headers.push(framing);
  }
  return body;
}

/// Headers by lower-case name, first spelling kept, values together (node:http merges names that differ in case).
function grouped(headers: Iterable<readonly [string, string]>, skip?: ReadonlySet<string>): Map<string, [string, string[]]> {
  const out = new Map<string, [string, string[]]>();
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    if (skip?.has(key) === true) continue;
    const had = out.get(key);
    if (had === undefined) out.set(key, [name, [value]]);
    else had[1].push(value);
  }
  return out;
}

export interface ExchangeInit {
  /// From [`dial`]; the exchange owns it.
  socket: net.Socket;
  method: string;
  /// Written on the request line as its UTF-8 bytes.
  target: string;
  headers: Iterable<readonly [string, string]>;
  /// As [`setLength`] returned it.
  body: OutBody;
  /// The answer's head must arrive within this (1xx answers do not stop the clock).
  responseMs: number;
  signal?: AbortSignal;
  maxHeaderSize?: number;
}

/// A response (its connection closes once the body is read: [`bodyOf`] or `response.resume()`), or the switched
/// connection of a `101`, paused, with the bytes that came after the head.
export type Answer =
  | { kind: "response"; response: IncomingMessage }
  | { kind: "upgrade"; response: IncomingMessage; socket: net.Socket; head: Buffer };

/// The UTF-8 bytes of `text` as a latin1 string; ASCII text is its own.
function latin1Of(text: string): string {
  return /[\u0080-\uffff]/.test(text) ? Buffer.from(text, "utf8").toString("latin1") : text;
}

/// Hands node:http the one dialed socket. Keep-alive: no `Connection` header of node:http's own, and a request body
/// is not cut short when the answer comes first.
class OneSocket extends http.Agent {
  constructor(readonly socket: net.Socket) {
    super({ keepAlive: true, maxSockets: 1 });
  }
  override createConnection(): net.Socket {
    return this.socket;
  }
}

/// One exchange per connection.
/// A rejected method, target, or header raises a `request` [`ExchangeError`] from `node:http`.
/// Connection errors after the answer head do not fail the exchange.
/// Read bytes reach the caller, while an incomplete body breaks [`bodyOf`]'s stream.
export class Exchange {
  /// Fails with `timeout`, `gone`, or `http` (broken connection or unreadable answer).
  readonly answer: Promise<Answer>;
  readonly #request: ClientRequest;
  readonly #agent: OneSocket;
  readonly #socket: net.Socket;
  readonly #unlisten: () => void;
  #written = false;
  #read = false;
  #over = false;

  constructor(init: ExchangeInit) {
    const socket = init.socket;
    this.#socket = socket;
    this.#agent = new OneSocket(socket);
    let request: ClientRequest | undefined;
    try {
      request = http.request({
        method: init.method,
        path: latin1Of(init.target), // node:http writes this string byte for byte
        setHost: false,
        agent: this.#agent,
        maxHeaderSize: init.maxHeaderSize ?? MAX_HEADER_SIZE,
      });
      // Before any header is set: an `Expect` given up front makes node:http build the head with `Connection`.
      request.removeHeader("connection");
      // No `Content-Length: 0` or chunked framing of node:http's own: framing comes from setLength only.
      (request as ClientRequest & { useChunkedEncodingByDefault: boolean }).useChunkedEncodingByDefault = false;
      for (const [name, values] of grouped(init.headers).values()) request.setHeader(name, values.length === 1 ? values[0]! : values);
    } catch (error) {
      request?.on("error", () => undefined);
      request?.destroy();
      this.#agent.destroy();
      socket.destroy();
      throw new ExchangeError("request", error);
    }
    this.#request = request;
    const { promise, resolve, reject } = Promise.withResolvers<Answer>();
    this.answer = promise;
    promise.catch(() => undefined);
    const fail = (error: ExchangeError): void => {
      clearTimeout(timer);
      reject(error);
      this.abort();
    };
    const timer = setTimeout(() => fail(new ExchangeError("timeout", "no answer in time")), init.responseMs);
    const gone = (): void => fail(new ExchangeError("gone", "the caller went away"));
    this.#unlisten = () => init.signal?.removeEventListener("abort", gone);
    request.on("socket", (taken: net.Socket) => taken.setKeepAlive(false)); // hyper's TcpStream had no probes
    request.on("finish", () => {
      this.#written = true;
      this.#settle();
    });
    let answered = false;
    request.on("response", (response: IncomingMessage) => {
      clearTimeout(timer);
      answered = true;
      // At once, before any await: node:http drops the bytes it parsed when the connection fails after them.
      tapOf(response);
      response.once("end", () => {
        this.#read = true;
        this.#settle();
      });
      resolve({ kind: "response", response });
    });
    request.on("upgrade", (response: IncomingMessage, _switched: Duplex, head: Buffer) => {
      clearTimeout(timer);
      answered = true;
      this.#over = true;
      this.#unlisten();
      socket.pause();
      resolve({ kind: "upgrade", response, socket, head });
    });
    request.on("error", (error: Error) => {
      if (!answered) return fail(new ExchangeError("http", error, socket.bytesWritten === 0));
      // The answer may arrive before the request body finishes.
      // Once the service answers, request-side errors do not affect the response; close after reading its body.
      this.#written = true;
      this.#settle();
    });
    if (init.signal?.aborted === true) gone();
    else init.signal?.addEventListener("abort", gone, { once: true });
    if (init.body.kind === "none") request.end();
    else if (init.body.kind === "bytes") request.end(init.body.bytes);
    else {
      request.flushHeaders(); // hyper wrote the head before the body's first bytes
      pipeline(Readable.fromWeb(init.body.stream), request, () => undefined); // a broken body fails the request
    }
  }

  /// The answer is read and the body written: the connection goes.
  #settle(): void {
    if (this.#written && this.#read && !this.#over) this.abort();
  }

  /// Drops the connection (after an upgrade too).
  abort(): void {
    this.#over = true;
    this.#unlisten();
    this.#request.destroy();
    this.#agent.destroy();
    this.#socket.destroy();
  }
}

/// Bytes a [`Tap`] holds before it pauses the answer (TCP backpressure to the service).
const TAP_HIGH_WATER = 64 * 1024;

/// Captures response-body bytes in arrival order, followed by end or failure.
/// `node:http` on a dialed socket discards parsed data unread when a connection fails.
/// Reading starts when the response head arrives.
class Tap {
  readonly #response: IncomingMessage;
  readonly #chunks: Buffer[] = [];
  #held = 0;
  #state: "open" | "end" | "broken" = "open";
  #wake: (() => void) | undefined;

  constructor(response: IncomingMessage) {
    this.#response = response;
    response.on("data", (chunk: Buffer) => {
      this.#chunks.push(chunk);
      this.#held += chunk.length;
      if (this.#held >= TAP_HIGH_WATER) response.pause();
      this.#poke();
    });
    response.once("end", () => this.#finish("end"));
    // A close before the end: the body broke off (or the exchange was dropped).
    response.once("close", () => this.#finish("broken"));
    response.on("error", () => this.#finish("broken"));
  }

  #poke(): void {
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }

  #finish(state: "end" | "broken"): void {
    if (this.#state !== "open") return;
    this.#state = state;
    this.#poke();
  }

  /// The rest of the body when all of it has arrived.
  whole(): Buffer | undefined {
    if (this.#state !== "end") return undefined;
    const all = this.#chunks.length === 1 ? this.#chunks[0]! : Buffer.concat(this.#chunks);
    this.#chunks.length = 0;
    this.#held = 0;
    return all;
  }

  /// The next bytes, `undefined` at the end; throws once the bytes before a break are read.
  async read(): Promise<Buffer | undefined> {
    for (;;) {
      const chunk = this.#chunks.shift();
      if (chunk !== undefined) {
        this.#held -= chunk.length;
        if (this.#held < TAP_HIGH_WATER && this.#state === "open") this.#response.resume();
        return chunk;
      }
      if (this.#state === "end") return undefined;
      if (this.#state === "broken") throw new Error("the answer's body broke off");
      await new Promise<void>((resolve) => (this.#wake = resolve));
    }
  }
}

const taps = new WeakMap<IncomingMessage, Tap>();

/// The [`Tap`] on `response`, attached now if it has none.
function tapOf(response: IncomingMessage): Tap {
  let tap = taps.get(response);
  if (tap === undefined) {
    tap = new Tap(response);
    taps.set(response, tap);
  }
  return tap;
}

/// The answer's body as a web stream read on demand (TCP backpressure to the service): the bytes that arrived, then
/// its end or its break. Cancelling it, or a body that breaks off, calls `abort`; a broken body errors the stream
/// with no reason (Bun prints a stream's `Error`).
export function bodyOf(response: IncomingMessage, abort: () => void): ReadableStream<Uint8Array> {
  const tap = tapOf(response);
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await tap.read();
          if (next === undefined) controller.close();
          else controller.enqueue(new Uint8Array(next.buffer, next.byteOffset, next.byteLength));
        } catch {
          abort();
          // Bun.serve drops a chunk it has not written yet when the stream errors in the same turn; one timer
          // later the bytes before the cut are on the wire first.
          await new Promise((resolve) => setTimeout(resolve, 1));
          controller.error(undefined);
        }
      },
      cancel: abort,
    },
    { highWaterMark: 0 },
  );
}

/// The answer's whole body when every byte of it has already arrived, else `undefined` (read it with [`bodyOf`]).
export function arrived(response: IncomingMessage): Buffer | undefined {
  return tapOf(response).whole();
}

/// An answer's `rawHeaders` as `[name, value]` pairs, names lower-case, in the order they came.
export function rawPairs(raw: readonly string[]): [string, string][] {
  const pairs: [string, string][] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) pairs.push([(raw[i] ?? "").toLowerCase(), raw[i + 1] ?? ""]);
  return pairs;
}

/// The close code ws fails a refused frame with (1002, 1007, 1009): kept on the error under ws's private symbol.
export function receiverCloseCode(error: Error): number {
  const key = Object.getOwnPropertySymbols(error).find((symbol) => symbol.description === "status-code");
  const code: unknown = key === undefined ? undefined : Reflect.get(error, key);
  return typeof code === "number" ? code : 1002;
}

/// Handshake headers ws writes itself.
// prettier-ignore
const WS_OWNS: ReadonlySet<string> = new Set(["connection", "upgrade", "sec-websocket-key", "sec-websocket-version",
  "sec-websocket-extensions", "sec-websocket-protocol"]);

export interface UpstreamInit {
  /// From [`dial`]; the handshake goes over it.
  socket: net.Socket;
  /// `ws://<authority><target>`: ws writes the request line and `Host` from it.
  url: string;
  headers: Iterable<readonly [string, string]>;
  protocols: readonly string[];
  /// The service's answer head must arrive within this.
  responseMs: number;
  /// The largest message in bytes; `0` is no limit.
  maxPayload: number;
  signal?: AbortSignal;
}

/// A successful switch carries the service's `101` response.
/// A refusal carries the service response; its body must be read before the connection closes.
export type Handshake = { kind: "open"; response: IncomingMessage } | { kind: "refused"; response: IncomingMessage };

/// Listen on `ws` before awaiting `handshake`: frames that came with the `101` arrive right after it opens.
export interface Upstream {
  ws: WebSocket;
  /// Fails with `timeout`, `gone` or `http` (broken connection, or a `101` ws refuses).
  handshake: Promise<Handshake>;
}

/// The service side of a WebSocket with the ws client over `socket`: the caller's headers and subprotocols, no
/// permessage-deflate, pings relayed not answered, no redirects. Throws a `request` [`ExchangeError`] when ws refuses
/// the URL, a header or a subprotocol.
export function openUpstream(init: UpstreamInit): Upstream {
  const headers: Record<string, string | string[]> = {};
  for (const [name, values] of grouped(init.headers, WS_OWNS).values()) headers[name] = values.length === 1 ? values[0]! : values;
  const options = {
    headers,
    createConnection: () => init.socket,
    perMessageDeflate: false,
    autoPong: false,
    followRedirects: false,
    maxPayload: init.maxPayload,
    maxHeaderSize: MAX_HEADER_SIZE,
  } satisfies Omit<WebSocket.ClientOptions, "headers" | "createConnection"> & ClientRequestArgs;
  let ws: WebSocket;
  try {
    ws = new WebSocket(init.url, [...init.protocols], options);
  } catch (error) {
    init.socket.destroy();
    throw new ExchangeError("request", error);
  }
  const { promise, resolve, reject } = Promise.withResolvers<Handshake>();
  promise.catch(() => undefined);
  let settled = false;
  let switched: IncomingMessage | undefined;
  const settle = (): boolean => {
    if (settled) return false;
    settled = true;
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", gone);
    return true;
  };
  const fail = (error: ExchangeError): void => {
    if (!settle()) return;
    reject(error);
    ws.terminate();
    init.socket.destroy();
  };
  // One deadline for the whole answer head (ws's `handshakeTimeout` restarts on every byte).
  const timer = setTimeout(() => fail(new ExchangeError("timeout", "no answer in time")), init.responseMs);
  const gone = (): void => fail(new ExchangeError("gone", "the caller went away"));
  const failed = (error: Error): void => fail(new ExchangeError("http", error));
  ws.on("error", failed); // stays after a refusal: ws reports the abandoned handshake as an error too
  // A refused upgrade: the service's answer goes back to the caller, and its connection closes once read.
  const close = (): void => void init.socket.destroy();
  ws.once("unexpected-response", (_request: ClientRequest, response: IncomingMessage) => {
    if (!settle()) return void response.destroy();
    tapOf(response);
    response.once("end", close);
    response.once("close", close);
    resolve({ kind: "refused", response });
  });
  ws.once("upgrade", (response: IncomingMessage) => (switched = response));
  ws.once("open", () => {
    if (switched === undefined) return fail(new ExchangeError("http", "the connection opened without a 101"));
    if (!settle()) return;
    ws.off("error", failed);
    resolve({ kind: "open", response: switched });
  });
  if (init.signal?.aborted === true) gone();
  else init.signal?.addEventListener("abort", gone, { once: true });
  return { ws, handshake: promise };
}
