//! Axum's `Multipart` extractor uses @remix-run/multipart-parser. Fields arrive as the body is read.
//! The route body limit applies only to bytes pulled; stopping early leaves unread bytes untouched.
//! Exceeding the limit returns axum's 413. Parser failures return 400 with parser details.
//!
//! `parseMime` uses the `mime` crate because axum's `Json` content-type check in `hono.ts` depends on it.
//! Boundary validation and part Content-Type display use the same parser.

import { ContentDisposition } from "@remix-run/headers";
import { type MultipartPart, parseMultipartStream } from "@remix-run/multipart-parser";
import type { Context } from "hono";

import { DEFAULT_BODY_LIMIT, MultipartError, Rejection, type OmzEnv } from "./hono.ts";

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

/// Why the body stopped: past the route's limit (axum's 413) or the client's body failed to arrive (500).
class BodyStop extends Error {
  constructor(readonly status: 413 | 500) {
    super("failed to read stream");
  }
}

/// The request body, pulled one chunk at a time and failing once more than `limit` bytes were pulled (axum's
/// `with_limited_body`).
function limited(body: ReadableStream<Uint8Array> | null, limit: number | null): ReadableStream<Uint8Array> {
  const reader = body?.getReader();
  let pulled = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let result: { done: boolean; value?: Uint8Array | undefined };
        try {
          result = reader === undefined ? { done: true } : await reader.read();
        } catch {
          return controller.error(new BodyStop(500));
        }
        if (result.done || result.value === undefined) return controller.close();
        pulled += result.value.byteLength;
        if (limit !== null && pulled > limit) {
          void reader?.cancel().catch(() => undefined);
          return controller.error(new BodyStop(413));
        }
        controller.enqueue(result.value);
      },
      cancel: (reason) => reader?.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

/// The character a `%XX` escape names.
const percentChar = (code: string): string => String.fromCharCode(Number.parseInt(code.slice(1), 16));

/// One part of a multipart body, as axum's `Field`.
/// The parser yields a part after all its data arrives. Unread fields are skipped.
export class Field {
  /// The `name` of its Content-Disposition, `null` without one.
  readonly name: string | null;
  /// The file name of its Content-Disposition: a decodable `filename*` (RFC 8187), else the plain `filename`.
  readonly fileName: string | null;
  /// Its Content-Type as `mime` displays it (lower-cased type), `null` when absent or not a valid mime type.
  readonly contentType: string | null;
  readonly #part: MultipartPart;

  constructor(part: MultipartPart) {
    this.#part = part;
    this.name = part.name ?? null;
    const disposition = part.headers["content-disposition"];
    // KEEP(H2: same bytes, same stored name; evidence server/src/core/multipart.test.ts, 66 corpus cases differ
    // without it) The library reads `\x` in a quoted value as `x`, so `C:\x\y.png` would become `C:xy.png`.
    // v0.2.5 (multer) unescaped only `\"` and kept the Windows path. Backslashes that escape no quote are doubled.
    const header = disposition?.replace(/\\(?!")/g, "\\\\");
    const name = header === undefined ? undefined : ContentDisposition.from(header).preferredFilename;
    // Browsers write `"`, LF and CR in a file name as `%22`, `%0A` and `%0D`, as the HTML multipart encoding says.
    // Bun's and undici's formData() decode them. v0.2.5 kept them literally, a bug fixed in the release notes.
    this.fileName = name?.replace(/%(22|0a|0d)/gi, percentChar) ?? null;
    const type = headerStr(part.headers["content-type"]);
    this.contentType = type === null ? null : (parseMime(type)?.source ?? null);
  }

  /// All of the field's data (`Field::bytes`).
  async bytes(): Promise<Uint8Array> {
    return this.#part.bytes;
  }

  /// The data as text, in the `charset` of its Content-Type or UTF-8, malformed bytes replaced (`Field::text`).
  async text(): Promise<string> {
    const params = this.contentType === null ? [] : (parseMime(this.contentType)?.params ?? []);
    const charset = params.find(([name]) => name === "charset")?.[1];
    let decoder: TextDecoder;
    try {
      decoder = new TextDecoder((charset ?? "utf-8") as "utf-8");
    } catch {
      decoder = new TextDecoder("utf-8");
    }
    return decoder.decode(this.#part.bytes);
  }
}

/// The `multipart/form-data` body of a request, read field by field (axum's `Multipart`).
export class Multipart {
  readonly #parts: AsyncGenerator<MultipartPart, void, unknown>;

  private constructor(parts: AsyncGenerator<MultipartPart, void, unknown>) {
    this.#parts = parts;
  }

  /// Axum's extractor returns 400 unless the Content-Type is `multipart/form-data` with a boundary.
  static from(c: Context<OmzEnv>): Multipart {
    const text = headerStr(c.req.raw.headers.get("content-type"));
    const boundary = text === null ? null : parseBoundary(text);
    if (boundary === null) throw new Rejection(400, "Invalid `boundary` for `multipart/form-data` request");
    const limit = c.get("bodyLimit") === undefined ? DEFAULT_BODY_LIMIT : c.get("bodyLimit");
    // The route's body limit is the only size limit, as in axum: none per part, on all parts or on their count.
    const options = { boundary, maxFileSize: Infinity, maxTotalSize: Infinity, maxParts: Infinity };
    return new Multipart(parseMultipartStream(limited(c.req.raw.body, limit), options));
  }

  /// The next field, or `null` after the closing boundary. Errors are [`MultipartError`]s: 413 past the route's
  /// body limit, 500 when the body fails to arrive, 400 with the parser's text for a body it refuses.
  async nextField(): Promise<Field | null> {
    try {
      const next = await this.#parts.next();
      return next.done === true ? null : new Field(next.value);
    } catch (error) {
      if (error instanceof BodyStop) throw new MultipartError(error.status, error.message);
      throw new MultipartError(400, error instanceof Error ? error.message : String(error));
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
