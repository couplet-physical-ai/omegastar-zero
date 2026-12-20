//! Axum's `Multipart` extractor as v0.2.5 ran it: multer 3.1.0's reader with httparse 1.10.1 for part headers.
//! Fields arrive as the body is read. The reader pulls more of the body only when it needs more.
//! The route body limit applies to the bytes pulled, so stopping early leaves the rest unread.
//! Past the limit the reader fails with axum's 413. A body it refuses is 400 with multer's text.
//!
//! `parseMime` uses the `mime` crate because axum's `Json` content-type check in `hono.ts` depends on it.
//! Boundary validation and part Content-Type display use the same parser.

import { ContentDisposition } from "@remix-run/headers";
import type { Context } from "hono";

import { DEFAULT_BODY_LIMIT, MultipartError, Rejection, type OmzEnv } from "./hono.ts";
import { debugStr } from "./log.ts";

/// A parsed `mime::Mime` with lower-cased type and subtype, a `+` suffix, and parameters.
/// Parameter names are lower-cased; values retain their input spelling.
/// `source` is the displayed MIME text, with the type, subtype, parameter names, and `charset` value lower-cased.
export interface Mime {
  type: string;
  subtype: string;
  suffix: string | null;
  params: [string, string][];
  source: string;
}

/// The `mime` crate's token bytes.
function isToken(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    "!#$%&'*+-.^_`|~".includes(String.fromCharCode(byte))
  );
}

/// `"…".parse::<mime::Mime>()` (mime 0.3.18); `null` for any parse error.
export function parseMime(s: string): Mime | null {
  if (s === "*/*") return { type: "*", subtype: "*", suffix: null, params: [], source: "*/*" };
  const bytes = Buffer.from(s, "utf8");
  const len = bytes.length;
  let i = 0;
  let slash: number;
  for (;;) {
    if (i >= len) return null;
    const c = bytes[i] ?? 0;
    if (isToken(c)) {
      i += 1;
      continue;
    }
    if (c === 0x2f && i > 0) {
      slash = i;
      i += 1;
      break;
    }
    return null;
  }
  let start = i;
  let plus = -1;
  let semicolon = -1;
  for (;;) {
    if (i >= len) break;
    const c = bytes[i] ?? 0;
    if (c === 0x2b && i > start) {
      plus = i;
      i += 1;
      continue;
    }
    if (c === 0x3b && i > start) {
      semicolon = i;
      i += 1;
      break;
    }
    if (isToken(c)) {
      i += 1;
      continue;
    }
    return null;
  }
  const text = (from: number, to: number) => bytes.subarray(from, to).toString("utf8");
  const params: [string, string][] = [];
  // Ranges to lower-case in `source`.
  const lower: [number, number][] = [[0, semicolon === -1 ? len : semicolon]];
  if (semicolon !== -1) {
    start = semicolon + 1;
    params: while (start < len) {
      let name: [number, number];
      for (;;) {
        if (i >= len) return null;
        const c = bytes[i] ?? 0;
        if (c === 0x20 && i === start) {
          start = i + 1;
          i += 1;
          continue params;
        }
        if (isToken(c)) {
          i += 1;
          continue;
        }
        if (c === 0x3d && i > start) {
          name = [start, i];
          start = i + 1;
          i += 1;
          break;
        }
        return null;
      }
      let value: [number, number];
      let quoted = false;
      for (;;) {
        const atEnd = i >= len;
        const c = bytes[i] ?? 0;
        if (quoted) {
          if (atEnd) return null;
          if (c === 0x22 && i > start) {
            value = [start, i];
            i += 1;
            break;
          }
          if (c > 31 && c !== 127) {
            i += 1;
            continue;
          }
          return null;
        }
        if (atEnd) {
          value = [start, len];
          start = len;
          break;
        }
        if (c === 0x22 && i === start) {
          quoted = true;
          start = i + 1;
          i += 1;
          continue;
        }
        if (isToken(c)) {
          i += 1;
          continue;
        }
        if (c === 0x3b && i > start) {
          value = [start, i];
          start = i + 1;
          i += 1;
          break;
        }
        return null;
      }
      if (quoted) {
        for (;;) {
          if (i >= len) {
            start = len;
            break;
          }
          const c = bytes[i] ?? 0;
          i += 1;
          if (c === 0x3b) {
            start = i;
            break;
          }
          if (c === 0x20) continue;
          return null;
        }
      }
      const paramName = text(name[0], name[1]).toLowerCase();
      params.push([paramName, text(value[0], value[1])]);
      lower.push(name);
      if (paramName === "charset") lower.push(value);
    }
  }
  let source: string;
  if (semicolon !== -1 && params.length === 0) {
    source = text(0, semicolon).toLowerCase();
  } else {
    const out = Buffer.from(bytes);
    for (const [from, to] of lower) {
      for (let k = from; k < to; k += 1) {
        const b = out[k] ?? 0;
        if (b >= 0x41 && b <= 0x5a) out[k] = b | 0x20;
      }
    }
    source = out.toString("utf8");
  }
  const essenceEnd = semicolon === -1 ? len : semicolon;
  return {
    type: text(0, slash).toLowerCase(),
    subtype: text(slash + 1, plus === -1 ? essenceEnd : plus).toLowerCase(),
    suffix: plus === -1 ? null : text(plus + 1, essenceEnd).toLowerCase(),
    params,
    source,
  };
}

/// `HeaderValue::to_str`: visible ASCII and tab only; `null` otherwise.
export function headerStr(value: string | null | undefined): string | null {
  return value !== null && value !== undefined && /^[\t\x20-\x7e]*$/.test(value) ? value : null;
}

/// `multer::parse_boundary` on a Content-Type value.
export function parseBoundary(contentType: string): string | null {
  const mime = parseMime(contentType);
  if (mime === null || mime.type !== "multipart" || mime.subtype !== "form-data") return null;
  return mime.params.find(([name]) => name === "boundary")?.[1] ?? null;
}

// KEEP(H1 v0.2.5 bytes: multer's accept, refuse and field answers; evidence src/core/multipart.test.ts, 427 of 428
// corpus cases against a real axum 0.8.9 + multer 3.1.0 build). @remix-run/multipart-parser hides each part's raw
// header bytes, refuses boundaries over 70 characters and needs a CRLF before a delimiter after byte 0.
// So it refused padding, bare LF header lines and Latin-1 header values that v0.2.5 took.
// It took bad header lines that v0.2.5 refused.
// The port below is multer's `poll_next_field`, `StreamBuffer` and `ContentDispositionAttr`,
// with httparse's `parse_headers`.

const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const SPACE = 0x20;
const QUOTE = 0x22;
const DASH = 0x2d;
const COLON = 0x3a;
const SEMICOLON = 0x3b;
const EQUALS = 0x3d;
const BACKSLASH = 0x5c;

const CRLF = Buffer.from("\r\n", "latin1");
const CRLF_CRLF = Buffer.from("\r\n\r\n", "latin1");

/// multer's `MAX_HEADERS`: httparse refuses a part with more header lines.
const MAX_HEADERS = 32;
/// The `http` crate's `MAX_HEADER_NAME_LEN`.
const MAX_HEADER_NAME_LEN = 65_535;

const incompleteStream = () => new MultipartError(400, "incomplete multipart stream");
const incompleteFieldData = (name: string | null) =>
  new MultipartError(400, `field ${debugStr(name ?? "<unknown>")} received with incomplete data`);
const readHeaderFailed = () => new MultipartError(400, "failed to read headers");
const incompleteHeaders = () => new MultipartError(400, "failed to read field complete headers");

/// httparse's header value bytes: tab, visible ASCII and every byte from 0x80.
function isValueByte(byte: number): boolean {
  return byte === TAB || (byte >= SPACE && byte <= 0x7e) || byte >= 0x80;
}

/// httparse's `parse_headers` in its default configuration, with multer's 32 header slots.
/// It reads up to the first empty line and returns `null` when the bytes end first (`Status::Partial`).
/// Every httparse error, too many headers included, is multer's `ReadHeaderFailed`.
function parseHeaders(s: Uint8Array): [string, Uint8Array][] | null {
  const headers: [string, Uint8Array][] = [];
  const n = s.length;
  let i = 0;
  for (;;) {
    if (i >= n) return null;
    let b = s[i++] ?? 0;
    if (b === CR) {
      if (i >= n) return null;
      if (s[i++] !== LF) throw readHeaderFailed();
      return headers;
    }
    if (b === LF) return headers;
    if (!isToken(b)) throw readHeaderFailed();
    const nameStart = i - 1;
    while (i < n && isToken(s[i] ?? 0)) i += 1;
    if (i >= n) return null;
    if (s[i++] !== COLON) throw readHeaderFailed();
    const name = Buffer.from(s.subarray(nameStart, i - 1)).toString("latin1");
    // Blanks after the colon, then the value up to the end of the line.
    let start = i;
    for (;;) {
      if (i >= n) return null;
      b = s[i++] ?? 0;
      if (b !== SPACE && b !== TAB) break;
      start = i;
    }
    if (isValueByte(b)) {
      while (i < n && isValueByte(s[i] ?? 0)) i += 1;
      if (i >= n) return null;
      b = s[i++] ?? 0;
    } else {
      start = i - 1;
    }
    let end = i - 1;
    if (b === CR) {
      if (i >= n) return null;
      if (s[i++] !== LF) throw readHeaderFailed();
    } else if (b !== LF) {
      throw readHeaderFailed();
    }
    if (headers.length === MAX_HEADERS) throw readHeaderFailed();
    while (end > start && (s[end - 1] === SPACE || s[end - 1] === TAB)) end -= 1;
    headers.push([name, s.subarray(start, end)]);
  }
}

/// Rust's `u8::is_ascii_whitespace`.
function isAsciiWs(byte: number | undefined): boolean {
  return byte === SPACE || byte === TAB || byte === LF || byte === 0x0c || byte === CR;
}

/// The bytes after leading ASCII white space and then `char`, or `null` when `char` does not come next.
function trimWsThen(bytes: Uint8Array, char: number): Uint8Array | null {
  let i = 0;
  while (i < bytes.length && isAsciiWs(bytes[i])) i += 1;
  return bytes[i] === char ? bytes.subarray(i + 1) : null;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/// multer's `ContentDispositionAttr::extract_from` for `name` or `filename`.
/// The attribute name must follow white space or `;`.
/// A quoted value runs to an unescaped quote, and a bare one to `;` or a space.
/// Only `\"` is unescaped, and the value must be UTF-8.
function dispositionAttr(attr: "name" | "filename", value: Uint8Array): string | null {
  const prefix = Buffer.from(attr, "latin1");
  let header = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  for (;;) {
    const i = header.indexOf(prefix);
    if (i === -1) return null;
    const suffix = header.subarray(i + prefix.length);
    if (i > 0 && !(isAsciiWs(header[i - 1]) || header[i - 1] === SEMICOLON)) {
      header = suffix;
      continue;
    }
    const rest = trimWsThen(suffix, EQUALS);
    if (rest === null) return null;
    let bytes: Uint8Array;
    let escaped = false;
    const quoted = trimWsThen(rest, QUOTE);
    if (quoted === null) {
      let j = 0;
      while (j < rest.length && isAsciiWs(rest[j])) j += 1;
      let end = j;
      while (end < rest.length && rest[end] !== SEMICOLON && rest[end] !== SPACE) end += 1;
      bytes = rest.subarray(j, end);
    } else {
      let k = quoted.indexOf(QUOTE);
      if (k === -1) return null;
      while (k > 0 && quoted[k - 1] === BACKSLASH) {
        escaped = true;
        const next = quoted.subarray(k + 1).indexOf(QUOTE);
        if (next === -1) return null;
        k += 1 + next;
      }
      bytes = quoted.subarray(0, k);
    }
    let text: string;
    try {
      text = strictUtf8.decode(bytes);
    } catch {
      return null;
    }
    return escaped ? text.replaceAll('\\"', '"') : text;
  }
}

/// The character a `%XX` escape names.
const percentChar = (code: string): string => String.fromCharCode(Number.parseInt(code.slice(1), 16));

/// The file name of a Content-Disposition value: a decodable `filename*` (RFC 8187), else multer's `filename`.
/// Browsers write `"`, LF and CR in a file name as `%22`, `%0A` and `%0D`, as the HTML multipart encoding says.
/// Bun's and undici's formData() decode them, and so does this. v0.2.5 ignored `filename*` and kept the escapes
/// literally, both fixed in the release notes.
function fileNameOf(disposition: Uint8Array): string | null {
  // The header library reads `\x` in a quoted value as `x`. Backslashes that escape no quote are doubled, so it
  // splits the parameters where multer does.
  const header = Buffer.from(disposition).toString("latin1").replace(/\\(?!")/g, "\\\\");
  const splat = ContentDisposition.from(header).filenameSplat;
  const extended = splat === undefined ? undefined : ContentDisposition.from({ filenameSplat: splat }).preferredFilename;
  const name = extended ?? dispositionAttr("filename", disposition);
  return name?.replace(/%(22|0a|0d)/gi, percentChar) ?? null;
}

/// The labels of the WHATWG replacement encoding, which decodes any data to one U+FFFD.
const REPLACEMENT_LABELS = new Set(["csiso2022kr", "hz-gb-2312", "iso-2022-cn", "iso-2022-cn-ext", "iso-2022-kr", "replacement"]);
const BYTE_ORDER_MARKS: [number[], string][] = [
  [[0xef, 0xbb, 0xbf], "utf-8"],
  [[0xff, 0xfe], "utf-16le"],
  [[0xfe, 0xff], "utf-16be"],
];

/// A decoder that keeps a byte order mark. The runtime takes every WHATWG label, though its types list only a few.
const decoder = (label: string) => new TextDecoder(label as "utf-8", { ignoreBOM: true });

/// encoding_rs's `Encoding::for_label(label).unwrap_or(UTF_8).decode(bytes)`, as multer's `Field::text` used it.
/// A byte order mark picks the encoding and is dropped. Malformed bytes become U+FFFD.
function decodeText(bytes: Uint8Array, label: string): string {
  for (const [mark, encoding] of BYTE_ORDER_MARKS) {
    if (mark.every((byte, i) => bytes[i] === byte)) return decoder(encoding).decode(bytes.subarray(mark.length));
  }
  if (REPLACEMENT_LABELS.has(label.trim().toLowerCase())) return bytes.length === 0 ? "" : "\uFFFD";
  let chosen: TextDecoder;
  try {
    chosen = decoder(label);
  } catch {
    chosen = decoder("utf-8");
  }
  return chosen.decode(bytes);
}

/// The bytes pulled and not yet parsed, as multer's `BytesMut`: pushed at the end, taken from the front.
/// Pushes never write over bytes already taken, so taken views stay valid.
class Buffered {
  #store: Buffer = Buffer.alloc(0);
  #start = 0;
  #end = 0;
  /// Where a failed search for `pattern` may resume, since only pushes came after it.
  #scan: { pattern: Buffer; from: number } | null = null;

  get length(): number {
    return this.#end - this.#start;
  }

  view(): Buffer {
    return this.#store.subarray(this.#start, this.#end);
  }

  push(chunk: Uint8Array): void {
    const length = this.length;
    if (length === 0) {
      this.#store = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      this.#start = 0;
      this.#end = chunk.byteLength;
      return;
    }
    if (this.#end + chunk.byteLength > this.#store.length) {
      // Room for twice what it holds keeps a long run of pushes linear.
      const store = Buffer.alloc(2 * (length + chunk.byteLength));
      this.#store.copy(store, 0, this.#start, this.#end);
      this.#store = store;
      this.#start = 0;
      this.#end = length;
    }
    this.#store.set(chunk, this.#end);
    this.#end += chunk.byteLength;
  }

  take(n: number): Buffer {
    const out = this.#store.subarray(this.#start, this.#start + n);
    this.#start += n;
    this.#scan = null;
    return out;
  }

  /// Where `pattern` starts, or -1 (`memmem::find`).
  find(pattern: Buffer): number {
    const from = this.#scan?.pattern === pattern ? this.#scan.from : 0;
    const at = this.view().indexOf(pattern, from);
    this.#scan = at === -1 ? { pattern, from: Math.max(0, this.length - pattern.length + 1) } : null;
    return at;
  }
}

/// The part of the body stream's reader the reader uses.
interface BodyReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
  cancel(): Promise<void>;
}

/// multer's `StreamingStage`.
type Stage = "first" | "boundary" | "type" | "padding" | "headers" | "data" | "eof";

const PENDING = Symbol("pending");

/// One part of a multipart body, as axum's `Field`. Read its data before asking for the next field.
/// A field left unread is skipped.
export class Field {
  /// The `name` of its Content-Disposition, `null` without one.
  readonly name: string | null;
  /// The file name of its Content-Disposition: a decodable `filename*` (RFC 8187), else the plain `filename`.
  readonly fileName: string | null;
  /// Its Content-Type as `mime` displays it (lower-cased type), `null` when absent or not a valid mime type.
  readonly contentType: string | null;
  readonly #next: () => Promise<Uint8Array | null>;

  /// `headers` maps lower-cased names to the last value given. `next` reads the field's next piece of data.
  constructor(headers: ReadonlyMap<string, Uint8Array>, next: () => Promise<Uint8Array | null>) {
    this.#next = next;
    const disposition = headers.get("content-disposition");
    this.name = disposition === undefined ? null : dispositionAttr("name", disposition);
    this.fileName = disposition === undefined ? null : fileNameOf(disposition);
    const type = headers.get("content-type");
    const text = type === undefined ? null : headerStr(Buffer.from(type).toString("latin1"));
    this.contentType = text === null ? null : (parseMime(text)?.source ?? null);
  }

  /// The next piece of the field's data, `null` after its end (`Field::chunk`).
  chunk(): Promise<Uint8Array | null> {
    return this.#next();
  }

  /// All of the field's data (`Field::bytes`).
  async bytes(): Promise<Uint8Array> {
    const pieces: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const piece = await this.#next();
      if (piece === null) break;
      pieces.push(piece);
      length += piece.byteLength;
    }
    const out = new Uint8Array(length);
    let at = 0;
    for (const piece of pieces) {
      out.set(piece, at);
      at += piece.byteLength;
    }
    return out;
  }

  /// The data as text in the `charset` of its Content-Type, UTF-8 by default, malformed bytes replaced (`Field::text`).
  async text(): Promise<string> {
    const params = this.contentType === null ? [] : (parseMime(this.contentType)?.params ?? []);
    const charset = params.find(([name]) => name === "charset")?.[1];
    return decodeText(await this.bytes(), charset ?? "utf-8");
  }
}

/// The `multipart/form-data` body of a request, read field by field (axum's `Multipart`).
export class Multipart {
  readonly #reader: BodyReader | null;
  readonly #limit: number | null;
  /// `--` and the boundary.
  readonly #dashBoundary: Buffer;
  /// CRLF, `--` and the boundary: the delimiter that ends a field's data.
  readonly #delimiter: Buffer;
  readonly #buf = new Buffered();
  #eof: boolean;
  #pulled = 0;
  #failure: MultipartError | null = null;
  #stage: Stage = "first";
  /// The number of the field being read, counted from 1.
  #field = 0;
  #fieldName: string | null = null;

  private constructor(body: ReadableStream<Uint8Array> | null, boundary: string, limit: number | null) {
    this.#reader = body === null ? null : body.getReader();
    this.#eof = body === null;
    this.#limit = limit;
    this.#dashBoundary = Buffer.from(`--${boundary}`, "utf8");
    this.#delimiter = Buffer.from(`\r\n--${boundary}`, "utf8");
  }

  /// Axum's extractor returns 400 unless the Content-Type is `multipart/form-data` with a boundary.
  static from(c: Context<OmzEnv>): Multipart {
    const text = headerStr(c.req.raw.headers.get("content-type"));
    const boundary = text === null ? null : parseBoundary(text);
    if (boundary === null) throw new Rejection(400, "Invalid `boundary` for `multipart/form-data` request");
    // The route's body limit is the only size limit, as in axum: none per part, on all parts or on their count.
    const limit = c.get("bodyLimit") === undefined ? DEFAULT_BODY_LIMIT : c.get("bodyLimit");
    return new Multipart(c.req.raw.body, boundary, limit);
  }

  /// The next field, or `null` after the closing boundary. Errors are [`MultipartError`]s: 413 past the route's
  /// body limit, 500 when the body fails to arrive, 400 with multer's text for a body it refuses.
  async nextField(): Promise<Field | null> {
    for (;;) {
      const next = this.#poll();
      if (next !== PENDING) return next;
      await this.#pull();
    }
  }

  /// Pulls one more piece of the body, as axum's `Limited` body passed it on.
  /// The piece that crosses the limit fails the read. A failure stays, so every later read fails with it.
  async #pull(): Promise<void> {
    if (this.#failure !== null) throw this.#failure;
    if (this.#eof || this.#reader === null) {
      this.#eof = true;
      return;
    }
    let result: { done: boolean; value?: Uint8Array | undefined };
    try {
      result = await this.#reader.read();
    } catch {
      throw this.#fail(500);
    }
    if (result.done || result.value === undefined) {
      this.#eof = true;
      return;
    }
    this.#pulled += result.value.byteLength;
    if (this.#limit !== null && this.#pulled > this.#limit) {
      void this.#reader.cancel().catch(() => undefined);
      throw this.#fail(413);
    }
    this.#buf.push(result.value);
  }

  #fail(status: 413 | 500): MultipartError {
    this.#failure = new MultipartError(status, "failed to read stream");
    return this.#failure;
  }

  /// `StreamBuffer::read_field_data`: `PENDING`, or whether the field ended and the data read.
  /// A CR near the end that may start the delimiter stays until more of the body arrives.
  #readFieldData(): typeof PENDING | [boolean, Uint8Array] {
    const buf = this.#buf;
    if (buf.length === 0) {
      if (this.#eof) throw incompleteFieldData(this.#fieldName);
      return PENDING;
    }
    const view = buf.view();
    const at = view.indexOf(this.#delimiter);
    if (at !== -1) {
      const bytes = buf.take(at);
      buf.take(CRLF.length);
      return [true, bytes];
    }
    if (this.#eof) throw incompleteFieldData(this.#fieldName);
    const cr = view.lastIndexOf(CR);
    const tail = Math.max(0, view.length - (this.#delimiter.length - 1));
    if (cr !== -1 && cr >= tail && this.#delimiter.includes(view.subarray(cr))) {
      return cr === 0 ? PENDING : [false, buf.take(cr)];
    }
    return [false, buf.take(view.length)];
  }

  /// One `poll_next_field` over the bytes pulled so far.
  #poll(): typeof PENDING | Field | null {
    const buf = this.#buf;
    // Whether to wait for more of the body; past its end that is multer's `IncompleteStream`.
    const wait = (): typeof PENDING => {
      if (this.#eof) throw incompleteStream();
      return PENDING;
    };
    if (this.#stage === "eof") return null;
    if (this.#stage === "first") {
      // Anything before the first `--boundary` is skipped, even with no CRLF before it.
      const at = buf.find(this.#dashBoundary);
      if (at === -1) return wait();
      buf.take(at);
      this.#stage = "boundary";
    }
    if (this.#stage === "data") {
      // The handler left the previous field unread.
      const read = this.#readFieldData();
      if (read === PENDING || !read[0]) return PENDING;
      this.#stage = "boundary";
    }
    if (this.#stage === "boundary") {
      if (buf.length < this.#dashBoundary.length) return wait();
      if (!buf.take(this.#dashBoundary.length).equals(this.#dashBoundary)) throw incompleteStream();
      this.#stage = "type";
    }
    if (this.#stage === "type") {
      if (buf.length < 2) return wait();
      const view = buf.view();
      if (view[0] === DASH && view[1] === DASH) {
        this.#stage = "eof";
        return null;
      }
      this.#stage = "padding";
    }
    if (this.#stage === "padding") {
      const view = buf.view();
      let blanks = 0;
      while (blanks < view.length && (view[blanks] === SPACE || view[blanks] === TAB)) blanks += 1;
      buf.take(blanks);
      if (buf.length < CRLF.length) return wait();
      if (!buf.take(CRLF.length).equals(CRLF)) throw incompleteStream();
      this.#stage = "headers";
    }
    if (this.#stage === "headers") {
      const end = buf.find(CRLF_CRLF);
      if (end === -1) return wait();
      // httparse stops at the first empty line, which may end in a bare LF, and drops the lines after it.
      const raw = parseHeaders(buf.take(end + CRLF_CRLF.length));
      if (raw === null) throw incompleteHeaders();
      const headers = new Map<string, Uint8Array>();
      for (const [name, value] of raw) {
        if (name.length > MAX_HEADER_NAME_LEN) {
          throw new MultipartError(400, `failed to decode field's raw header name: ${debugStr(name)}`);
        }
        headers.set(name.toLowerCase(), value);
      }
      this.#stage = "data";
      this.#field += 1;
      const index = this.#field;
      const field = new Field(headers, () => this.#chunk(index));
      this.#fieldName = field.name;
      return field;
    }
    return PENDING;
  }

  /// `Field::poll_next` for field number `index`: `null` once it ended or a later field began.
  async #chunk(index: number): Promise<Uint8Array | null> {
    for (;;) {
      if (this.#stage !== "data" || this.#field !== index) return null;
      const read = this.#readFieldData();
      if (read !== PENDING) {
        if (read[0]) this.#stage = "boundary";
        return new Uint8Array(read[1].buffer, read[1].byteOffset, read[1].byteLength);
      }
      await this.#pull();
    }
  }
}

/// One part of a `multipart/form-data` body, read whole by [`multipart`].
export interface MultipartField {
  /// The part's name; empty when its Content-Disposition has none.
  name: string;
  filename: string | null;
  contentType: string | null;
  data: Uint8Array;
}

/// Every part of the body in order. Rust handlers usually read each field's bytes in turn.
export async function multipart(c: Context<OmzEnv>): Promise<MultipartField[]> {
  const form = Multipart.from(c);
  const fields: MultipartField[] = [];
  for (;;) {
    const field = await form.nextField();
    if (field === null) return fields;
    const data = await field.bytes();
    fields.push({ name: field.name ?? "", filename: field.fileName, contentType: field.contentType, data });
  }
}
