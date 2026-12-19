//! reqwest's `multipart::Form` and `multipart::Part` (reqwest 0.13.5): the same boundary shape, part headers,
//! percent-encoding of field names, file name escaping and computed length, so a form sent by
//! [`HttpClient`](./http.ts) has the bytes the Rust client sent.

import { parseMime } from "./multipart.ts";

/// A MIME type `mimeStr` could not parse (reqwest's builder error).
export class MimeError extends Error {
  constructor(mime: string) {
    super(`builder error: invalid mime ${JSON.stringify(mime)}`);
    this.name = "MimeError";
  }
}

const ENCODER = new TextEncoder();

function bytesOf(value: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof value === "string") return ENCODER.encode(value);
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

/// One field of a [`MultipartForm`]: its value, an optional file name and MIME type, and extra headers.
export class MultipartPart {
  readonly value: Uint8Array;
  #fileName: string | undefined;
  #mime: string | undefined;
  #headers: [string, string][] = [];

  private constructor(value: Uint8Array) {
    this.value = value;
  }

  /// `Part::text`: a text value, sent as UTF-8 with no Content-Type.
  static text(value: string): MultipartPart {
    return new MultipartPart(ENCODER.encode(value));
  }

  /// `Part::bytes`: a binary value with no Content-Type.
  static bytes(value: Uint8Array | ArrayBuffer | string): MultipartPart {
    return new MultipartPart(bytesOf(value));
  }

  /// `Part::file_name`.
  fileName(name: string): this {
    this.#fileName = name;
    return this;
  }

  /// `Part::mime_str`: the Content-Type as `mime` displays it (type, subtype and parameter names lower-cased);
  /// throws [`MimeError`] when it does not parse.
  mimeStr(mime: string): this {
    const parsed = parseMime(mime);
    if (parsed === null) throw new MimeError(mime);
    this.#mime = parsed.source;
    return this;
  }

  /// `Part::headers`: more headers after Content-Disposition and Content-Type, names lower-cased.
  headers(headers: [string, string][]): this {
    this.#headers = headers.map(([name, value]) => [name.toLowerCase(), value]);
    return this;
  }

  /// The part's header block (without the blank line), as reqwest's `encode_headers`.
  encodeHeaders(name: string, encoding: PercentEncoding): Uint8Array {
    let text = "Content-Disposition: form-data; ";
    const encoded = percentEncode(name, encoding);
    text += encoded === null ? `name="${name}"` : `name*=utf-8''${encoded}`;
    if (this.#fileName !== undefined) {
      const legal = this.#fileName
        .replaceAll("\\", "\\\\")
        .replaceAll('"', '\\"')
        .replaceAll("\r", "\\\r")
        .replaceAll("\n", "\\\n");
      text += `; filename="${legal}"`;
    }
    if (this.#mime !== undefined) text += `\r\nContent-Type: ${this.#mime}`;
    for (const [key, value] of this.#headers) text += `\r\n${key}: ${value}`;
    return ENCODER.encode(text);
  }
}

/// How field names are percent-encoded: `PathSegment` (reqwest's default), `AttrChar` or `NoOp`.
export type PercentEncoding = "path-segment" | "attr-char" | "noop";

/// reqwest's `gen_boundary`: four random 64-bit numbers in hex, joined by dashes.
export function genBoundary(): string {
  const words = crypto.getRandomValues(new BigUint64Array(4));
  return [...words].map((word) => word.toString(16).padStart(16, "0")).join("-");
}

/// A `multipart/form-data` body, as reqwest's `multipart::Form`.
export class MultipartForm {
  readonly #boundary: string;
  readonly #fields: [string, MultipartPart][] = [];
  #encoding: PercentEncoding = "path-segment";

  /// A form with a random boundary; tests may pass one.
  constructor(boundary: string = genBoundary()) {
    this.#boundary = boundary;
  }

  /// `Form::boundary`.
  boundary(): string {
    return this.#boundary;
  }

  /// `Form::text`.
  text(name: string, value: string): this {
    return this.part(name, MultipartPart.text(value));
  }

  /// `Form::part`.
  part(name: string, part: MultipartPart): this {
    this.#fields.push([name, part]);
    return this;
  }

  /// `Form::percent_encode_path_segment`.
  percentEncodePathSegment(): this {
    this.#encoding = "path-segment";
    return this;
  }

  /// `Form::percent_encode_attr_chars`.
  percentEncodeAttrChars(): this {
    this.#encoding = "attr-char";
    return this;
  }

  /// `Form::percent_encode_noop`.
  percentEncodeNoop(): this {
    this.#encoding = "noop";
    return this;
  }

  /// The Content-Type `RequestBuilder::multipart` sets.
  contentType(): string {
    return `multipart/form-data; boundary=${this.#boundary}`;
  }

  /// Whether the form has no fields (its body is empty).
  isEmpty(): boolean {
    return this.#fields.length === 0;
  }

  /// The whole body: each part as `--boundary`, its headers, a blank line, the value and CRLF, then the closing
  /// `--boundary--`. Empty for a form without fields.
  bytes(): Uint8Array {
    if (this.#fields.length === 0) return new Uint8Array(0);
    const chunks: Uint8Array[] = [];
    for (const [name, part] of this.#fields) {
      chunks.push(ENCODER.encode(`--${this.#boundary}\r\n`));
      chunks.push(part.encodeHeaders(name, this.#encoding));
      chunks.push(ENCODER.encode("\r\n\r\n"));
      chunks.push(part.value);
      chunks.push(ENCODER.encode("\r\n"));
    }
    chunks.push(ENCODER.encode(`--${this.#boundary}--\r\n`));
    return Buffer.concat(chunks);
  }

  /// A browser-style `FormData` as reqwest parts: a string is `Part::text`, a `File` or `Blob` is `Part::bytes`
  /// with its name (`blob` for a bare `Blob`) as the file name and its type, when set, as the MIME type.
  static async fromFormData(data: FormData, boundary?: string): Promise<MultipartForm> {
    const form = new MultipartForm(boundary);
    const entries: [string, string | Blob][] = [];
    data.forEach((value, name) => entries.push([name, value]));
    for (const [name, value] of entries) {
      if (typeof value === "string") {
        form.text(name, value);
        continue;
      }
      const blob = value as Blob;
      const part = MultipartPart.bytes(new Uint8Array(await blob.arrayBuffer()));
      part.fileName(blob instanceof File ? blob.name : "blob");
      if (blob.type !== "") part.mimeStr(blob.type);
      form.part(name, part);
    }
    return form;
  }
}

/// Bytes `percent_encoding` leaves alone: the inverse of reqwest's encode sets (every byte above 0x7f and every
/// control byte is always encoded).
const FRAGMENT = ' "<>`';
const PATH = `${FRAGMENT}#?{}`;
const PATH_SEGMENT = `${PATH}/%`;
const ATTR_KEEP = "!#$&+-.^_`|~";

function encodes(byte: number, encoding: PercentEncoding): boolean {
  if (byte < 0x20 || byte >= 0x7f) return true;
  const char = String.fromCharCode(byte);
  if (encoding === "path-segment") return PATH_SEGMENT.includes(char);
  const alphanumeric = /[0-9A-Za-z]/.test(char);
  return !alphanumeric && !ATTR_KEEP.includes(char);
}

/// `utf8_percent_encode(name, set)`; `null` when nothing needed encoding (reqwest's `Cow::Borrowed`).
function percentEncode(name: string, encoding: PercentEncoding): string | null {
  if (encoding === "noop") return null;
  let out = "";
  let changed = false;
  for (const byte of ENCODER.encode(name)) {
    if (encodes(byte, encoding)) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      changed = true;
    } else {
      out += String.fromCharCode(byte);
    }
  }
  return changed ? out : null;
}
