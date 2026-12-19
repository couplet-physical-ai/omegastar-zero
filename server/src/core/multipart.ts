//! axum's `Multipart` extractor over multer 3.1, streaming: fields come one at a time as the body arrives, the
//! route's body limit applies to the bytes actually pulled (a handler that stops early never reads past it), and
//! every error has multer's text and the status axum gives it.

import type { Context } from "hono";

import { DEFAULT_BODY_LIMIT, MultipartError, Rejection, type OmzEnv } from "./hono.ts";

/// A parsed `mime::Mime`: lower-cased type and subtype, the suffix after `+`, the parameters (names lower-cased,
/// values as sent) and `source`, the text `Mime` displays (type, subtype and parameter names lower-cased, the
/// `charset` value too).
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
  if (value === null || value === undefined) return null;
  for (let k = 0; k < value.length; k += 1) {
    const b = value.charCodeAt(k);
    if (!(b === 0x09 || (b >= 0x20 && b < 0x7f))) return null;
  }
  return value;
}

/// `multer::parse_boundary` on a Content-Type value.
export function parseBoundary(contentType: string): string | null {
  const mime = parseMime(contentType);
  if (mime === null || mime.type !== "multipart" || mime.subtype !== "form-data") return null;
  return mime.params.find(([name]) => name === "boundary")?.[1] ?? null;
}

/// Rust's `{:?}` of a `str`.
function debugStr(text: string): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\0") out += "\\0";
    else if (ch !== " " && /^[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Grapheme_Extend}]$/u.test(ch)) {
      out += `\\u{${code.toString(16)}}`;
    } else out += ch;
  }
  return `${out}"`;
}

const incompleteStream = () => new MultipartError(400, "incomplete multipart stream");
const incompleteFieldData = (name: string | null) =>
  new MultipartError(400, `field ${debugStr(name ?? "<unknown>")} received with incomplete data`);
const readHeaderFailed = () => new MultipartError(400, "failed to read headers");
const incompleteHeaders = () => new MultipartError(400, "failed to read field complete headers");

/// httparse's header value bytes.
function isValueToken(byte: number): boolean {
  return byte === 0x09 || (byte >= 0x20 && byte <= 0x7e) || byte >= 0x80;
}

/// httparse `parse_headers` with 32 slots; `null` when partial. Values are raw bytes, trailing space trimmed.
function parseHeaders(s: Uint8Array): [string, Uint8Array][] | null {
  const headers: [string, Uint8Array][] = [];
  const n = s.length;
  let i = 0;
  for (;;) {
    if (i >= n) return null;
    let b = s[i++] ?? 0;
    if (b === 0x0d) {
      if (i >= n) return null;
      if (s[i++] !== 0x0a) throw readHeaderFailed();
      return headers;
    }
    if (b === 0x0a) return headers;
    if (!isToken(b)) throw readHeaderFailed();
    const nameStart = i - 1;
    while (i < n && isToken(s[i] ?? 0)) i += 1;
    if (i >= n) return null;
    b = s[i++] ?? 0;
    if (b !== 0x3a) throw readHeaderFailed();
    const name = Buffer.from(s.subarray(nameStart, i - 1)).toString("latin1");
    let value: Uint8Array | null = null;
    for (;;) {
      if (i >= n) return null;
      b = s[i++] ?? 0;
      if (b === 0x20 || b === 0x09) continue;
      if (isValueToken(b)) break;
      if (b === 0x0d) {
        if (i >= n) return null;
        if (s[i++] !== 0x0a) throw readHeaderFailed();
      } else if (b !== 0x0a) {
        throw readHeaderFailed();
      }
      value = new Uint8Array();
      break;
    }
    if (value === null) {
      const valueStart = i - 1;
      while (i < n && isValueToken(s[i] ?? 0)) i += 1;
      if (i >= n) return null;
      b = s[i++] ?? 0;
      if (b === 0x0d) {
        if (i >= n) return null;
        if (s[i++] !== 0x0a) throw readHeaderFailed();
        value = s.subarray(valueStart, i - 2);
      } else if (b === 0x0a) {
        value = s.subarray(valueStart, i - 1);
      } else {
        throw readHeaderFailed();
      }
    }
    if (headers.length === 32) throw readHeaderFailed();
    let end = value.length;
    while (end > 0 && [0x20, 0x09, 0x0d, 0x0a].includes(value[end - 1] ?? 0)) end -= 1;
    headers.push([name, value.subarray(0, end)]);
  }
}

function isAsciiWs(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d;
}

function trimWsThen(bytes: Uint8Array, ch: number): Uint8Array | null {
  let i = 0;
  while (i < bytes.length && isAsciiWs(bytes[i] ?? 0)) i += 1;
  return bytes[i] === ch ? bytes.subarray(i + 1) : null;
}

function indexOf(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
  return Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength).indexOf(needle, from);
}

/// multer's `ContentDispositionAttr::extract_from` for `name` or `filename`.
function dispositionAttr(prefixText: "name" | "filename", value: Uint8Array): string | null {
  const prefix = Buffer.from(prefixText, "latin1");
  let header = value;
  for (;;) {
    const i = indexOf(header, prefix);
    if (i === -1) return null;
    const suffix = header.subarray(i + prefix.length);
    if (i > 0 && !(isAsciiWs(header[i - 1] ?? 0) || header[i - 1] === 0x3b)) {
      header = suffix;
      continue;
    }
    const rest = trimWsThen(suffix, 0x3d);
    if (rest === null) return null;
    let bytes: Uint8Array;
    let escaped = false;
    const quoted = trimWsThen(rest, 0x22);
    if (quoted !== null) {
      let k = quoted.indexOf(0x22);
      if (k === -1) return null;
      while (k > 0 && quoted[k - 1] === 0x5c) {
        escaped = true;
        const next = quoted.subarray(k + 1).indexOf(0x22);
        if (next === -1) return null;
        k = k + 1 + next;
      }
      bytes = quoted.subarray(0, k);
    } else {
      let j = 0;
      while (j < rest.length && isAsciiWs(rest[j] ?? 0)) j += 1;
      const trimmed = rest.subarray(j);
      let end = 0;
      while (end < trimmed.length && trimmed[end] !== 0x3b && trimmed[end] !== 0x20) end += 1;
      bytes = trimmed.subarray(0, end);
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return null;
    }
    return escaped ? text.replaceAll('\\"', '"') : text;
  }
}

type Stage =
  | "FindingFirstBoundary"
  | "ReadingBoundary"
  | "DeterminingBoundaryType"
  | "ReadingTransportPadding"
  | "ReadingFieldHeaders"
  | "ReadingFieldData"
  | "Eof";

const CRLF = Buffer.from("\r\n", "latin1");
const CRLF_CRLF = Buffer.from("\r\n\r\n", "latin1");
const PENDING = Symbol("pending");

/// The part of a body stream reader `Multipart` uses.
interface BodyReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
  cancel(): Promise<void>;
}

/// One part of a multipart body (axum's `Field`). Read its data with [`bytes`], [`text`] or [`chunk`] before
/// asking for the next field; a field left unread is skipped.
export class Field {
  constructor(
    private readonly form: Multipart,
    readonly index: number,
    /// The `name` of its Content-Disposition, `null` without one.
    readonly name: string | null,
    /// The `filename` of its Content-Disposition.
    readonly fileName: string | null,
    /// Its Content-Type as `mime` displays it (lower-cased type), `null` when absent or not a valid mime type.
    readonly contentType: string | null,
    /// Its headers, names lower-cased (the last of a repeated header).
    readonly headers: Map<string, string>,
  ) {}

  /// The next piece of data, `null` at the end of the field (`Field::chunk`).
  chunk(): Promise<Uint8Array | null> {
    return this.form.fieldChunk(this.index);
  }

  /// All of the field's data (`Field::bytes`).
  async bytes(): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    for (;;) {
      const part = await this.chunk();
      if (part === null) return Buffer.concat(parts);
      parts.push(part);
    }
  }

  /// The data as text, in the `charset` of its Content-Type or UTF-8, malformed bytes replaced (`Field::text`).
  async text(): Promise<string> {
    const charset = this.contentType === null ? undefined : parseMime(this.contentType)?.params.find(([n]) => n === "charset")?.[1];
    let decoder: TextDecoder;
    try {
      decoder = new TextDecoder((charset ?? "utf-8") as "utf-8");
    } catch {
      decoder = new TextDecoder("utf-8");
    }
    return decoder.decode(await this.bytes());
  }
}

/// The `multipart/form-data` body of a request, read field by field (axum's `Multipart`).
export class Multipart {
  #buf: Buffer = Buffer.alloc(0);
  #eof = false;
  #stage: Stage = "FindingFirstBoundary";
  #nextIndex = 0;
  #fieldName: string | null = null;
  #pulled = 0;
  #reader: BodyReader | null;
  readonly #limit: number | null;
  readonly #boundary: string;
  readonly #dashBoundary: Buffer;

  private constructor(body: ReadableStream<Uint8Array> | null, boundary: string, limit: number | null) {
    this.#reader = body === null ? null : (body.getReader() as unknown as BodyReader);
    this.#eof = body === null;
    this.#boundary = boundary;
    this.#dashBoundary = Buffer.from(`--${boundary}`, "utf8");
    this.#limit = limit;
  }

  /// The extractor: 400 `Invalid `boundary` for `multipart/form-data` request` unless the Content-Type is
  /// `multipart/form-data` with a boundary.
  static from(c: Context<OmzEnv>): Multipart {
    const text = headerStr(c.req.raw.headers.get("content-type"));
    const boundary = text === null ? null : parseBoundary(text);
    if (boundary === null) throw new Rejection(400, "Invalid `boundary` for `multipart/form-data` request");
    const limit = c.get("bodyLimit") === undefined ? DEFAULT_BODY_LIMIT : c.get("bodyLimit");
    return new Multipart(c.req.raw.body, boundary, limit);
  }

  /// Pulls one more piece of the body; past the limit it is axum's 413 `Request payload is too large`.
  async #pull(): Promise<void> {
    if (this.#eof || this.#reader === null) {
      this.#eof = true;
      return;
    }
    let result: { done: boolean; value?: Uint8Array | undefined };
    try {
      result = await this.#reader.read();
    } catch {
      throw new MultipartError(500, "failed to read stream");
    }
    if (result.done || result.value === undefined) {
      this.#eof = true;
      return;
    }
    this.#pulled += result.value.byteLength;
    if (this.#limit !== null && this.#pulled > this.#limit) {
      void this.#reader.cancel().catch(() => undefined);
      throw new MultipartError(413, "failed to read stream");
    }
    this.#buf = this.#buf.length === 0 ? Buffer.from(result.value) : Buffer.concat([this.#buf, result.value]);
  }

  #take(n: number): Buffer {
    const out = this.#buf.subarray(0, n);
    this.#buf = this.#buf.subarray(n);
    return out;
  }

  /// `StreamBuffer::read_field_data`: `PENDING`, or whether the field ended and the bytes read.
  #readFieldData(): typeof PENDING | [boolean, Uint8Array] {
    if (this.#buf.length === 0) {
      if (this.#eof) throw incompleteFieldData(this.#fieldName);
      return PENDING;
    }
    const deriv = Buffer.from(`\r\n--${this.#boundary}`, "utf8");
    const idx = this.#buf.indexOf(deriv);
    if (idx !== -1) {
      const bytes = this.#take(idx);
      this.#take(CRLF.length);
      return [true, bytes];
    }
    if (this.#eof) throw incompleteFieldData(this.#fieldName);
    const remIdx = Math.max(0, this.#buf.length - (deriv.length - 1));
    const cr = this.#buf.subarray(remIdx).lastIndexOf(0x0d);
    if (cr !== -1) {
      const at = remIdx + cr;
      if (deriv.indexOf(this.#buf.subarray(at)) !== -1) {
        const bytes = this.#take(at);
        return bytes.length === 0 ? PENDING : [false, bytes];
      }
    }
    return [false, this.#take(this.#buf.length)];
  }

  /// One `poll_next_field` over what has arrived.
  #poll(): typeof PENDING | Field | null {
    if (this.#stage === "Eof") return null;
    if (this.#stage === "FindingFirstBoundary") {
      const idx = this.#buf.indexOf(this.#dashBoundary);
      if (idx !== -1) {
        this.#take(idx);
        this.#stage = "ReadingBoundary";
      } else {
        if (this.#eof) throw incompleteStream();
        return PENDING;
      }
    }
    if (this.#stage === "ReadingFieldData") {
      const read = this.#readFieldData();
      if (read === PENDING) return PENDING;
      if (!read[0]) return PENDING;
      this.#stage = "ReadingBoundary";
    }
    if (this.#stage === "ReadingBoundary") {
      if (this.#buf.length < this.#dashBoundary.length) {
        if (this.#eof) throw incompleteStream();
        return PENDING;
      }
      if (!this.#take(this.#dashBoundary.length).equals(this.#dashBoundary)) throw incompleteStream();
      this.#stage = "DeterminingBoundaryType";
    }
    if (this.#stage === "DeterminingBoundaryType") {
      if (this.#buf.length < 2) {
        if (this.#eof) throw incompleteStream();
        return PENDING;
      }
      if (this.#buf[0] === 0x2d && this.#buf[1] === 0x2d) {
        this.#stage = "Eof";
        return null;
      }
      this.#stage = "ReadingTransportPadding";
    }
    if (this.#stage === "ReadingTransportPadding") {
      let pos = 0;
      while (pos < this.#buf.length && (this.#buf[pos] === 0x20 || this.#buf[pos] === 0x09)) pos += 1;
      this.#take(pos);
      if (this.#buf.length === 0) {
        if (this.#eof) throw incompleteStream();
        return PENDING;
      }
      if (this.#buf.length < 2) {
        if (this.#eof) throw incompleteStream();
        return PENDING;
      }
      if (!this.#take(2).equals(CRLF)) throw incompleteStream();
      this.#stage = "ReadingFieldHeaders";
    }
    if (this.#stage === "ReadingFieldHeaders") {
      const end = this.#buf.indexOf(CRLF_CRLF);
      if (end === -1) {
        if (this.#eof) throw incompleteStream();
        return PENDING;
      }
      const raw = parseHeaders(this.#take(end + 4));
      if (raw === null) throw incompleteHeaders();
      const headers = new Map<string, Uint8Array>();
      for (const [name, value] of raw) headers.set(name.toLowerCase(), value);
      this.#stage = "ReadingFieldData";
      const index = this.#nextIndex;
      this.#nextIndex += 1;
      const cd = headers.get("content-disposition");
      const name = cd === undefined ? null : dispositionAttr("name", cd);
      const fileName = cd === undefined ? null : dispositionAttr("filename", cd);
      this.#fieldName = name;
      const typeBytes = headers.get("content-type");
      const typeText = typeBytes === undefined ? null : headerStr(Buffer.from(typeBytes).toString("latin1"));
      const contentType = typeText === null ? null : (parseMime(typeText)?.source ?? null);
      const textHeaders = new Map<string, string>();
      for (const [k, v] of headers) textHeaders.set(k, Buffer.from(v).toString("latin1"));
      return new Field(this, index, name, fileName, contentType, textHeaders);
    }
    return PENDING;
  }

  /// The next field, or `null` after the closing boundary. Errors are [`MultipartError`]s.
  async nextField(): Promise<Field | null> {
    for (;;) {
      const result = this.#poll();
      if (result !== PENDING) return result;
      await this.#pull();
    }
  }

  /// `Field::poll_next` for the field with `index`.
  async fieldChunk(index: number): Promise<Uint8Array | null> {
    for (;;) {
      if (this.#stage !== "ReadingFieldData" || this.#nextIndex - 1 !== index) return null;
      const read = this.#readFieldData();
      if (read !== PENDING) {
        if (read[0]) this.#stage = "ReadingBoundary";
        return read[1];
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

/// Every part of the body, in order (a handler that reads each field's bytes in turn, as most Rust handlers did).
export async function multipart(c: Context<OmzEnv>): Promise<MultipartField[]> {
  const form = Multipart.from(c);
  const fields: MultipartField[] = [];
  for (;;) {
    const field = await form.nextField();
    if (field === null) return fields;
    fields.push({ name: field.name ?? "", filename: field.fileName, contentType: field.contentType, data: await field.bytes() });
  }
}
