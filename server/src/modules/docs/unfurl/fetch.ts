/**
 * One deadline covers DNS, connect, TLS, and reads. Every answer address is checked, and the socket is pinned to it.
 * Up to three redirects are rechecked. Content type is checked before reading a capped body. URLs are never logged.
 *
 * Each hop uses its own `node:http` or `node:https` request agent. Requests are never pooled or proxied.
 * The agent's `lookup` returns only policy-checked addresses, so the checked address is the one dialed.
 * DNS does not resolve the host again after validation. TLS uses the URL host for SNI and certificate verification.
 *
 * Failures map to `FetchError` kinds such as timeout, connect, and protocol. An optional `signal` aborts the fetch
 * when the request disconnects. The fetch rejects with the abort reason.
 */

import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { type LookupFunction, type TcpNetConnectOpts, isIP } from "node:net";
import { Duplex } from "node:stream";
import * as tls from "node:tls";

import { sniff } from "../../../lib/docmodel/index.ts";
import { headEnded } from "./html.ts";
import { check, parseIp, publicAddr, resolve as resolveUrl, type SafeUrl, type SocketAddr } from "./policy.ts";

export const USER_AGENT = "Mozilla/5.0 (compatible; OmegaStarZeroLinkPreview/1.0)";
export const MAX_REDIRECTS = 3;
/** Page bytes read at most (reading also stops at `</head>` or `<body`). */
export const MAX_PAGE_BYTES = 1 << 20;
export const CONNECT_TIMEOUT = 3_000; // ms
/** The largest image the proxy serves. */
export const MAX_IMAGE_BYTES = 5 << 20;
/** Image bytes a size probe reads. */
export const MAX_PROBE_BYTES = 64 << 10;
const PAGE_ACCEPT = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1";
const IMAGE_ACCEPT = "image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9,*/*;q=0.1";
/** How long one address is tried before the next one is (hyper-util's happy-eyeballs delay). */
const HAPPY_EYEBALLS = 300; // ms
/** hyper's response head limit (its read buffer), so heads hyper read are read. */
const MAX_HEAD_BYTES = 8192 + 4096 * 100;

type Kind = "Page" | "Image";

/** What a fetch reads: a page head, a whole image, or an image's first bytes. */
export interface Want {
  readonly kind: Kind;
  readonly max_bytes: number;
  /** A body cut at `max_bytes` (or by a slow host) is still an answer */
  readonly partial_ok: boolean;
}

export const Want = {
  PAGE: { kind: "Page", max_bytes: MAX_PAGE_BYTES, partial_ok: true },
  IMAGE: { kind: "Image", max_bytes: MAX_IMAGE_BYTES, partial_ok: false },
  PROBE: { kind: "Image", max_bytes: MAX_PROBE_BYTES, partial_ok: true },
} as const satisfies Record<string, Want>;

/** Where answers may point. Routes always use `Public`; nothing in config or a request can pick another. */
export type Policy =
  /** System DNS; every answer must pass the address policy. */
  | { kind: "Public" }
  /**
   * Tests may resolve every host to IP strings. Only 127.0.0.1 answers pass. Connections use `port`.
   * `ca` supplies a replacement PEM trust root for test TLS.
   */
  | { kind: "LoopbackForTests"; port: number; resolve: (host: string) => string[]; ca?: string };

export const Policy = {
  Public: { kind: "Public" } as Policy,
};

/** Why a fetch was refused or failed (short codes; never the URL). */
export type FetchErrorKind =
  | "Url"
  | "Dns"
  | "DnsTimeout"
  | "PrivateAddress"
  | "Connect"
  | "Timeout"
  | "Protocol"
  | "Status"
  | "RedirectWithoutLocation"
  | "RedirectRefused"
  | "TooManyRedirects"
  | "ContentType"
  | "Encoding"
  | "TooLarge"
  | "NotImage";

const MESSAGES: Record<Exclude<FetchErrorKind, "Status">, string> = {
  Url: "the URL policy refused the link",
  Dns: "the host did not resolve",
  DnsTimeout: "the host lookup timed out",
  PrivateAddress: "the host resolves to a non-public address",
  Connect: "the connection failed",
  Timeout: "the fetch timed out",
  Protocol: "the response broke the protocol",
  RedirectWithoutLocation: "a redirect named no location",
  RedirectRefused: "the URL policy refused a redirect",
  TooManyRedirects: "more than 3 redirects",
  ContentType: "the page is not HTML",
  Encoding: "the page is compressed",
  TooLarge: "the body is larger than allowed",
  NotImage: "the body is not a raster image",
};

/** Why a fetch was refused or failed (short codes; never the URL). `status` is set for `Status`. */
export class FetchError extends Error {
  readonly kind: FetchErrorKind;
  readonly status?: number;

  constructor(kind: FetchErrorKind, status?: number) {
    super(kind === "Status" ? `the page answered status ${status ?? 0}` : MESSAGES[kind]);
    this.name = "FetchError";
    this.kind = kind;
    if (kind === "Status") this.status = status ?? 0;
  }

  /** `FetchError::Status(status)`. */
  static Status(status: number): FetchError {
    return new FetchError("Status", status);
  }

  /** The host was slow to answer, so trying again later may work. */
  isTimeout(): boolean {
    return this.kind === "Timeout" || this.kind === "DnsTimeout";
  }

  /** Rust's derived `PartialEq`. */
  equals(other: FetchError): boolean {
    return this.kind === other.kind && this.status === other.status;
  }
}

/** Image bytes whose magic names a raster kind (never SVG or anything scriptable). */
export class Image {
  constructor(
    readonly kind: sniff.ImageKind,
    readonly bytes: Uint8Array,
  ) {}

  /** Rust `Image::sniff`; async because docmodel's `sniffKind` is. */
  static async fromBytes(bytes: Uint8Array): Promise<Image | null> {
    const kind = await sniff.sniffKind(bytes);
    return kind !== sniff.ImageKind.None ? new Image(kind, bytes) : null;
  }

  mime(): string {
    return sniff.mime(this.kind);
  }
}

/** A 200 answer's bytes (a page's head, cut when `truncated`), read from `url` (the final hop). */
export interface Fetched {
  url: SafeUrl;
  body: Uint8Array;
  truncated: boolean;
  /** The declared `Content-Length` */
  content_length: number | null;
}

type Hop = { kind: "Done"; fetched: Fetched } | { kind: "Redirect"; location: string };

/** The page at `url`, fetched under `policy` before `deadline` (a `performance.now()` instant). At most 3 redirects. */
export function page(
  policy: Policy,
  url: string,
  blocked: readonly string[],
  deadline: number,
  signal?: AbortSignal,
): Promise<Fetched> {
  return fetch(policy, url, blocked, Want.PAGE, deadline, signal);
}

/** The whole image at `url` (at most 5 MiB), sniffed: anything but PNG, JPEG, GIF, WebP, AVIF or ICO is refused. */
export async function image(
  policy: Policy,
  url: string,
  blocked: readonly string[],
  deadline: number,
  signal?: AbortSignal,
): Promise<Image> {
  const fetched = await fetch(policy, url, blocked, Want.IMAGE, deadline, signal);
  const found = await Image.fromBytes(fetched.body);
  if (found === null) throw new FetchError("NotImage");
  return found;
}

/** What `want` asks of `url`, under the same policy, redirects and deadline as [`page`]. */
export async function fetch(
  policy: Policy,
  url: string,
  blocked: readonly string[],
  want: Want,
  deadline: number,
  signal?: AbortSignal,
): Promise<Fetched> {
  signal?.throwIfAborted();
  try {
    let current = check(url, blocked);
    if (current === null) throw new FetchError("Url");
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      const next = await hop(policy, current, want, deadline, signal);
      signal?.throwIfAborted();
      if (next.kind === "Done") return next.fetched;
      current = resolveUrl(next.location, current.url, blocked);
      if (current === null) throw new FetchError("RedirectRefused");
    }
    throw new FetchError("TooManyRedirects");
  } catch (error) {
    // A dropped future has no result: the caller sees the cancellation, never a fetch error.
    if (signal?.aborted === true) throw signal.reason;
    throw error;
  }
}

async function hop(policy: Policy, url: SafeUrl, want: Want, deadline: number, signal?: AbortSignal): Promise<Hop> {
  const addrs = await resolveHost(policy, url, deadline, signal);
  const left = deadline - performance.now();
  if (left <= 0) throw new FetchError("Timeout");
  // One connection per hop: it reaches only this host, only at the validated addresses, never through a proxy.
  const exchange = new Exchange(url, addrs, want, Math.min(left, CONNECT_TIMEOUT), trusted(policy));
  const timer = setTimeout(() => exchange.stop(), left);
  const onAbort = (): void => exchange.stop();
  if (signal?.aborted === true) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await exchange.response;
    const headers = headerPairs(response.rawHeaders);
    const status = response.statusCode ?? 0;
    if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
      return { kind: "Redirect", location: location(headers) };
    }
    if (status !== 200) throw FetchError.Status(status);
    const contentLength = declaredLength(headers);
    gate(headers, contentLength, want);
    const read = await readBody(response, want, exchange, closeFramed(headers));
    if (!read.ok) throw read.error;
    return {
      kind: "Done",
      fetched: { url, body: read.body, truncated: read.truncated, content_length: contentLength },
    };
  } catch (error) {
    // reqwest's `classify`: past the deadline a timeout, before the connection a connect failure, else protocol.
    if (error instanceof FetchError) throw error;
    throw new FetchError(exchange.failure());
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    exchange.close();
  }
}

/** Raw response headers in order: lower-case names, values as Latin-1 strings (one char per byte). */
export type HeaderMap = [name: string, value: string][];

// `headers.get(name).and_then(|v| v.to_str().ok())`: the first value, only when it is visible ASCII or tabs.
function headerStr(headers: HeaderMap, name: string): string | null {
  const found = headers.find(([n]) => n === name);
  if (found === undefined) return null;
  return /^[\t\x20-\x7e]*$/.test(found[1]) ? found[1] : null;
}

/** Exported for tests: decided before a body byte is read: the type, the encoding and a declared length. */
export function gate(headers: HeaderMap, length: number | null, want: Want): void {
  const mime = contentType(headers);
  const typed = want.kind === "Page" ? mime === "text/html" || mime === "application/xhtml+xml" : imageTypeOk(mime);
  if (!typed) throw new FetchError("ContentType");
  const over = length !== null && length > want.max_bytes;
  if (over && !want.partial_ok) throw new FetchError("TooLarge");
  const encoding = headerStr(headers, "content-encoding") ?? "identity";
  if (encoding.trim().toLowerCase() !== "identity") throw new FetchError("Encoding");
}

/** Before reading an image body: `image/*` but never SVG, or an unlabeled blob (CDNs mislabel images). */
export function imageTypeOk(mime: string): boolean {
  if (mime.includes("svg") || mime.includes("xml")) return false;
  return (
    mime.startsWith("image/") || mime === "" || mime === "application/octet-stream" || mime === "binary/octet-stream"
  );
}

/** `text/html; charset=UTF-8` gives `text/html`. */
export function contentType(headers: HeaderMap): string {
  const raw = headerStr(headers, "content-type") ?? "";
  return (raw.split(";")[0] ?? "").trim().replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function headerPairs(raw: string[]): HeaderMap {
  const out: HeaderMap = [];
  for (let i = 0; i + 1 < raw.length; i += 2) out.push([(raw[i] as string).toLowerCase(), raw[i + 1] as string]);
  return out;
}

// The `Content-Length` when it frames the body (no transfer coding); the parser has already refused a bad one.
function declaredLength(headers: HeaderMap): number | null {
  if (headers.some(([n]) => n === "transfer-encoding")) return null;
  const length = Number(headers.find(([n]) => n === "content-length")?.[1] ?? Number.NaN);
  return Number.isSafeInteger(length) ? length : null;
}

// The body runs to the close: the last transfer coding is not chunked, or there is none and no `Content-Length`.
function closeFramed(headers: HeaderMap): boolean {
  const codings = headers.filter(([n]) => n === "transfer-encoding").flatMap(([, v]) => v.split(","));
  if (codings.length > 0) return codings.at(-1)?.trim().toLowerCase() !== "chunked";
  return !headers.some(([n]) => n === "content-length");
}

function location(headers: HeaderMap): string {
  const value = (headerStr(headers, "location") ?? "").trim();
  if (value === "") throw new FetchError("RedirectWithoutLocation");
  return value;
}

// Resolution

interface Answer {
  addr: SocketAddr;
  v6: boolean;
  value: bigint;
  zone: string;
}

async function resolveHost(policy: Policy, url: SafeUrl, deadline: number, signal?: AbortSignal): Promise<SocketAddr[]> {
  let answers: SocketAddr[];
  if (policy.kind === "Public") {
    answers = await lookupHost(url.host, url.port, deadline, signal);
  } else {
    answers = policy.resolve(url.host).map((ip) => ({ ip, port: policy.port }));
  }
  return validated(policy, answers);
}

// System DNS lookup honors the deadline and abort signal. It cannot be cancelled, so late answers are discarded.
async function lookupHost(host: string, port: number, deadline: number, signal?: AbortSignal): Promise<SocketAddr[]> {
  // DNS lookups cannot be cancelled, so check the deadline and abort signal before starting one.
  if (deadline - performance.now() <= 0 || signal?.aborted === true) throw new FetchError("DnsTimeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), Math.max(0, deadline - performance.now()));
    onAbort = () => resolve("late");
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  const lookup = Promise.resolve()
    .then(() => Bun.dns.lookup(host, { backend: "system", socketType: "tcp", port }))
    .then(
      (found) => found.map((answer): SocketAddr => ({ ip: answer.address, port })),
      () => "failed" as const,
    );
  try {
    const out = await Promise.race([lookup, late]);
    if (out === "late") throw new FetchError("DnsTimeout");
    if (out === "failed") throw new FetchError("Dns");
    return out;
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}

/** Exported for tests: one answer the policy refuses rejects the whole host (DNS rebinding cannot pick the good one); IPv4 first. */
export function validated(policy: Policy, answers: SocketAddr[]): SocketAddr[] {
  if (answers.length === 0) throw new FetchError("Dns");
  const parsed: Answer[] = [];
  for (const addr of answers) {
    const ip = parseIp(addr.ip);
    if (ip === null) throw new FetchError("PrivateAddress");
    parsed.push({ addr, v6: ip.v6, value: ip.value, zone: ip.zone });
  }
  parsed.sort(compareAnswers);
  const unique = parsed.filter((a, i) => i === 0 || compareAnswers(parsed[i - 1] as Answer, a) !== 0);
  const allowed = (a: Answer): boolean =>
    policy.kind === "Public" ? publicAddr(a.addr) : !a.v6 && a.value === 0x7f00_0001n;
  if (!unique.every(allowed)) throw new FetchError("PrivateAddress");
  return unique.map((a) => a.addr);
}

function compareAnswers(a: Answer, b: Answer): number {
  if (a.v6 !== b.v6) return a.v6 ? 1 : -1;
  if (a.value !== b.value) return a.value < b.value ? -1 : 1;
  if (a.addr.port !== b.addr.port) return a.addr.port - b.addr.port;
  return a.zone < b.zone ? -1 : a.zone > b.zone ? 1 : 0;
}

// The exchange (node:http over the vetted addresses)

/** Exported for tests: the request headers a fetch sends, in order (the user agent and host follow). */
export function requestHeaders(want: Want): HeaderMap {
  return [
    ["accept", want.kind === "Page" ? PAGE_ACCEPT : IMAGE_ACCEPT],
    ["accept-language", "en-US,en;q=0.8"],
    ["accept-encoding", "identity"],
    ["connection", "close"],
  ];
}

/**
 * A `lookup` that answers the vetted addresses whatever it is asked, so the socket can only reach them. Node skips
 * `lookup` only for an IP-literal host, which `check` never accepts.
 */
function vetted(addrs: SocketAddr[]): LookupFunction {
  const answers = addrs.map((a) => ({ address: a.ip, family: isIP(a.ip) }));
  return (_host, options, callback) => {
    const first = answers[0] as { address: string; family: number };
    if (options.all === true) callback(null, answers);
    else callback(null, first.address, first.family);
  };
}

let roots: string[] | null | undefined;

// TLS uses the platform verifier and system trust store. Bundled roots are used only when that store is empty.
function systemRoots(): string[] | null {
  if (roots === undefined) {
    try {
      const found = tls.getCACertificates("system");
      roots = found.length > 0 ? found : null;
    } catch {
      roots = null;
    }
  }
  return roots;
}

function trusted(policy: Policy): string[] | null {
  return policy.kind === "LoopbackForTests" && policy.ca !== undefined ? [policy.ca] : systemRoots();
}

/** A TLS connection, and whether its TCP end came before a `close_notify`. */
interface Link {
  readonly socket: tls.TLSSocket;
  /** rustls failed such a read with `UnexpectedEof` */
  readonly unclean: () => boolean;
}

// Whether TLS ended its reading side. Node exposes no public flag for it.
function readEnded(socket: tls.TLSSocket): boolean {
  const state: unknown = Reflect.get(socket, "_readableState");
  return typeof state === "object" && state !== null && Reflect.get(state, "ended") === true;
}

/**
 * TLS over a pass-through stream on the TCP socket, so the TCP end is seen before TLS sees it. TLS decrypts each
 * chunk as it is passed on, even while its reader is paused. A `close_notify` has ended TLS by the time every chunk
 * before the TCP end is passed on. The TCP end goes to TLS after that check.
 */
function secureLink(dial: TcpNetConnectOpts, options: tls.ConnectionOptions): Link {
  const tcp = net.connect(dial);
  const wire = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      tcp.write(chunk, (error) => callback(error ?? null));
    },
    final(callback) {
      tcp.end();
      callback();
    },
    destroy(error, callback) {
      tcp.destroy();
      callback(error);
    },
  });
  const socket = tls.connect({ ...options, socket: wire });
  let tcpEnded = false;
  let settled = false;
  let unclean = false;
  // Runs after TLS took each chunk, so it sees what TLS made of every byte before the TCP end.
  const settle = (): void => {
    if (settled || !tcpEnded || wire.readableLength > 0) return;
    settled = true;
    unclean = !readEnded(socket);
    wire.push(null);
  };
  tcp.on("data", (chunk: Buffer) => wire.push(chunk));
  wire.on("data", settle);
  tcp.once("end", () => {
    tcpEnded = true;
    settle();
  });
  tcp.once("error", (error) => socket.destroy(error));
  tcp.once("close", () => {
    if (!tcpEnded) socket.destroy();
  });
  socket.once("close", () => tcp.destroy());
  return { socket, unclean: () => unclean };
}

/** The request options a hop sets: node:http passes the socket ones on to `net.connect`. */
type RequestOptions = https.RequestOptions & Pick<TcpNetConnectOpts, "autoSelectFamily" | "autoSelectFamilyAttemptTimeout">;

/** One GET on a connection of its own. `stop()` (the deadline or the caller) fails everything still in flight. */
class Exchange {
  /** The response head; rejects when the request fails before one arrived */
  readonly response: Promise<http.IncomingMessage>;
  private readonly request: http.ClientRequest;
  private answer: http.IncomingMessage | null = null;
  private connected = false;
  private stopped = false;
  private link: Link | null = null;
  // reqwest's connect timeout, over TCP and TLS together.
  private readonly connectTimer: ReturnType<typeof setTimeout>;

  constructor(url: SafeUrl, addrs: SocketAddr[], want: Want, connectTimeout: number, ca: string[] | null) {
    const secure = url.url.protocol === "https:";
    const headers: Record<string, string> = Object.fromEntries(requestHeaders(want));
    headers["user-agent"] = USER_AGENT;
    headers.host = url.url.host;
    const dial: TcpNetConnectOpts = {
      host: url.host,
      // A port in the URL wins over the resolver's (hyper-util `set_port`); else the answer's.
      port: url.url.port === "" ? (addrs[0] as SocketAddr).port : Number(url.url.port),
      lookup: vetted(addrs),
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: HAPPY_EYEBALLS,
    };
    const options: RequestOptions = {
      host: url.host,
      port: dial.port,
      path: `${url.url.pathname}${url.url.search}`,
      headers,
      maxHeaderSize: MAX_HEAD_BYTES,
    };
    if (secure) {
      const crypto: tls.ConnectionOptions = { servername: url.host, ALPNProtocols: ["http/1.1"] };
      if (ca !== null) crypto.ca = ca;
      // No agent: the request runs on this one connection.
      options.createConnection = () => {
        this.link = secureLink(dial, crypto);
        return this.link.socket;
      };
    } else {
      Object.assign(options, dial, { agent: false });
    }
    this.connectTimer = setTimeout(() => this.stop(), connectTimeout);
    this.request = (secure ? https : http).request(options);
    this.request.once("socket", (socket) => {
      socket.once(secure ? "secureConnect" : "connect", () => {
        this.connected = true;
        clearTimeout(this.connectTimer);
      });
    });
    this.response = new Promise((resolve, reject) => {
      this.request.once("response", (answer) => {
        clearTimeout(this.connectTimer);
        this.answer = answer;
        answer.on("error", () => undefined);
        resolve(answer);
      });
      // Errors after the answer arrived reach the body read through the answer.
      this.request.on("error", reject);
      // A request closed without an answer (an unasked-for 101 Switching Protocols, a stop) has failed.
      this.request.once("close", () => reject(new Error("closed without an answer")));
    });
    this.request.end();
  }

  /** What a failure was: past the deadline a timeout, before the connection a connect failure, else protocol. */
  failure(): FetchErrorKind {
    if (this.stopped) return "Timeout";
    return this.connected ? "Protocol" : "Connect";
  }

  /** The TCP end came before a `close_notify`. */
  uncleanEnd(): boolean {
    return this.link?.unclean() === true;
  }

  stop(): void {
    this.stopped = true;
    const error = new FetchError("Timeout");
    this.request.destroy(error);
    this.answer?.destroy(error);
  }

  close(): void {
    clearTimeout(this.connectTimer);
    this.request.destroy();
    this.answer?.destroy();
  }
}

// The body through the caps. A body cut short of its framing, a broken connection or the deadline ends the read
// with what arrived (`cut`).
async function readBody(answer: http.IncomingMessage, want: Want, exchange: Exchange, toClose: boolean): Promise<Body> {
  const body = new ByteBuf();
  try {
    for await (const chunk of answer as AsyncIterable<Uint8Array>) {
      const done = take(body, chunk, want);
      if (done !== null) return done;
    }
  } catch {
    return cut(body.take(), want, new FetchError(exchange.failure()));
  }
  // rustls failed the read that met a TCP end without `close_notify`, so a body framed by the close is cut.
  if (toClose && exchange.uncleanEnd()) return cut(body.take(), want, new FetchError("Protocol"));
  return { ok: true, body: body.take(), truncated: false };
}

/** A read's end: the bytes and whether they were cut, or why there is no answer. */
export type Body = { ok: true; body: Uint8Array; truncated: boolean } | { ok: false; error: FetchError };

/** A growable byte buffer (`Vec<u8>`). */
export class ByteBuf {
  private buf: Uint8Array;
  length = 0;

  constructor(initial: Uint8Array = new Uint8Array(0)) {
    this.buf = new Uint8Array(Math.max(64, initial.length));
    this.buf.set(initial);
    this.length = initial.length;
  }

  push(bytes: Uint8Array): void {
    if (this.length + bytes.length > this.buf.length) {
      const next = new Uint8Array(Math.max(this.buf.length * 2, this.length + bytes.length));
      next.set(this.buf.subarray(0, this.length));
      this.buf = next;
    }
    this.buf.set(bytes, this.length);
    this.length += bytes.length;
  }

  view(): Uint8Array {
    return this.buf.subarray(0, this.length);
  }

  /** `mem::take`: the bytes, leaving the buffer empty. */
  take(): Uint8Array {
    const out = this.buf.slice(0, this.length);
    this.buf = new Uint8Array(64);
    this.length = 0;
    return out;
  }
}

/** Exported for tests: appends a chunk; non-null ends the read: the cap was passed, or a page's head ended. */
export function take(body: ByteBuf, chunk: Uint8Array, want: Want): Body | null {
  const from = Math.max(0, body.length - 8);
  const room = Math.max(0, want.max_bytes - body.length);
  body.push(chunk.subarray(0, Math.min(chunk.length, room)));
  if (chunk.length > room) {
    return want.partial_ok
      ? { ok: true, body: body.take(), truncated: true }
      : { ok: false, error: new FetchError("TooLarge") };
  }
  if (want.kind === "Page" && headEnded(body.view(), from)) {
    return { ok: true, body: body.take(), truncated: true };
  }
  return null;
}

/** Exported for tests: a cut page or probe is still an answer when something arrived; a cut image is not. */
export function cut(body: Uint8Array, want: Want, error: FetchError): Body {
  if (body.length === 0 || !want.partial_ok) return { ok: false, error };
  return { ok: true, body, truncated: true };
}
