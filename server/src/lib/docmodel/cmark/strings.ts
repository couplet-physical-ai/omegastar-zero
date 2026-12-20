// pulldown-cmark 0.13.6 (MIT). `CowStr` and `InlineStr` are storage optimisations for strings.
// In TypeScript, both are plain `string` types. Only the type names and the required UTF-8 helpers remain.

/** `CowStr<'a>`: a string that is borrowed from the input, boxed or inlined in Rust; a JS string here. */
export type CowStr = string;

/** `InlineStr`: a short string stored inline in Rust; a JS string here. */
export type InlineStr = string;

const DECODER = new TextDecoder();
const ENCODER = new TextEncoder();

/** The UTF-8 bytes of `s` (`str::as_bytes`). */
export function utf8Bytes(s: string): Uint8Array {
  return ENCODER.encode(s);
}

/**
 * `&text[start..end]` where `bytes` is the UTF-8 encoding of `text` and both offsets are char boundaries.
 * When the text is pure ASCII (`text.length === bytes.length`) the JS string is sliced directly.
 */
export function sliceUtf8(text: string, bytes: Uint8Array, start: number, end: number): string {
  if (text.length === bytes.length) return text.slice(start, end);
  return DECODER.decode(bytes.subarray(start, end));
}

/** `str::from_utf8(&bytes[start..end])` for bytes known to be valid UTF-8. */
export function decodeUtf8(bytes: Uint8Array, start = 0, end = bytes.length): string {
  return DECODER.decode(bytes.subarray(start, end));
}
