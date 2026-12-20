//! Outgoing `multipart/form-data` bodies follow reqwest's Rust `multipart::Form` and `Part` API.
//! The built-in `FormData` chooses the boundary and writes part headers using HTML's WHATWG rules.

import { parseMime } from "./multipart.ts";

/// A MIME type `mimeStr` could not parse.
export class MimeError extends Error {
  constructor(mime: string) {
    super(`not a MIME type: ${JSON.stringify(mime)}`);
    this.name = "MimeError";
  }
}

/// One field of a [`MultipartForm`]: text or bytes, with an optional file name and MIME type.
export class MultipartPart {
  readonly #value: string | Uint8Array;
  #fileName: string | undefined;
  #mime: string | undefined;

  private constructor(value: string | Uint8Array) {
    this.#value = value;
  }

  /// `Part::text`: a text value, sent as UTF-8.
  static text(value: string): MultipartPart {
    return new MultipartPart(value);
  }

  /// `Part::bytes`: a binary value.
  static bytes(value: Uint8Array | ArrayBuffer | string): MultipartPart {
    return new MultipartPart(typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value));
  }

  /// `Part::file_name`.
  fileName(name: string): this {
    this.#fileName = name;
    return this;
  }

  /// `Part::mime_str`: throws [`MimeError`] when `mime` does not parse as the `mime` crate parses it. A text part
  /// without a file name goes as a plain form field, which carries no Content-Type, so its type is checked but not
  /// sent.
  mimeStr(mime: string): this {
    const parsed = parseMime(mime);
    if (parsed === null) throw new MimeError(mime);
    this.#mime = parsed.source;
    return this;
  }

  /// The `FormData` value: a string for a text part without a file name, else a `File` (file name `""` when unset).
  entry(): string | File {
    if (typeof this.#value === "string" && this.#fileName === undefined) return this.#value;
    return new File([this.#value], this.#fileName ?? "", { type: this.#mime ?? "" });
  }
}

/// A `multipart/form-data` body, as reqwest's `multipart::Form`: a built-in `FormData` underneath.
export class MultipartForm {
  readonly #data: FormData;

  constructor() {
    this.#data = new FormData();
  }

  /// A browser-style `FormData` as a form, its entries as they are.
  static fromFormData(data: FormData): MultipartForm {
    const form = new MultipartForm();
    data.forEach((value, name) => form.#data.append(name, value));
    return form;
  }

  /// `Form::text`.
  text(name: string, value: string): this {
    return this.part(name, MultipartPart.text(value));
  }

  /// `Form::part`.
  part(name: string, part: MultipartPart): this {
    this.#data.append(name, part.entry());
    return this;
  }

  /// Whether the form has no fields.
  isEmpty(): boolean {
    return this.#data.keys().next().done === true;
  }

  /// The form as the built-in `FormData`, the way to send it: `fetch` and `new Request` add its own
  /// `multipart/form-data; boundary=…` Content-Type and its length.
  toFormData(): FormData {
    return this.#data;
  }

  /// The encoded body and its Content-Type (`multipart/form-data; boundary=…`), as `new Response(formData)`
  /// writes them; for a sender that needs the bytes and their length up front.
  async encode(): Promise<{ body: Uint8Array; contentType: string }> {
    const response = new Response(this.#data);
    // Bun forgets the header once the body has been read: take it first.
    const contentType = response.headers.get("content-type") ?? "";
    return { body: await response.bytes(), contentType };
  }
}
