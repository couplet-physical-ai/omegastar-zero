//! Strict base64 decoding on the built-in `Uint8Array.fromBase64`, as the Rust code decoded: the `base64` 0.22
//! engines `STANDARD` (padded, canonical) and `URL_SAFE_NO_PAD`, and PEM bodies as rustls-pki-types read them.
//! The glue only covers what the built-in does differently: it skips ASCII whitespace and needs `=` padding.
//! Every decoder throws `Base64Error` (the runtime's message) on input the Rust engine refused.
//! Encoding needs no helper: `Buffer.from(bytes).toString("base64" | "base64url")` is already canonical.

/// Input the Rust engine refused. The message is the runtime's.
export class Base64Error extends Error {
  override name = "Base64Error";
}

type Input = string | Uint8Array;

/// `STANDARD.decode`: the standard alphabet, `=` padding required, no whitespace, canonical last symbol.
export function decodeBase64(input: Input): Uint8Array {
  const text = asText(input);
  if (/[\t\n\f\r ]/.test(text)) throw new Base64Error("whitespace is not base64");
  return run(() => Uint8Array.fromBase64(text, { lastChunkHandling: "strict" }));
}

/// `URL_SAFE_NO_PAD.decode`: the URL-safe alphabet, no `=`, no whitespace, canonical last symbol.
export function decodeBase64UrlNoPad(input: Input): Uint8Array {
  const text = asText(input);
  if (/[\t\n\f\r =]/.test(text)) throw new Base64Error("whitespace or padding is not unpadded base64url");
  const padded = text + "=".repeat((4 - (text.length % 4)) % 4);
  return run(() => Uint8Array.fromBase64(padded, { alphabet: "base64url", lastChunkHandling: "strict" }));
}

/// A PEM body as rustls-pki-types decodes it: whitespace (TAB, LF, VT, FF, CR, space) skipped, padding optional.
export function decodeBase64Pem(input: Input): Uint8Array {
  const text = asText(input).replace(/\v/g, "");
  return run(() => Uint8Array.fromBase64(text, { lastChunkHandling: "loose" }));
}

/// Bytes are read one byte per character, so any non-ASCII byte is refused as a foreign symbol.
function asText(input: Input): string {
  return typeof input === "string" ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString("latin1");
}

function run(decode: () => Uint8Array): Uint8Array {
  try {
    return decode();
  } catch (error) {
    throw new Base64Error(error instanceof Error ? error.message : String(error), { cause: error });
  }
}
