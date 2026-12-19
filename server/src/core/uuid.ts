//! UUID text parsing as the `uuid` crate (1.29) does it (`Uuid::parse_str`), with its error texts,
//! so `Path<Uuid>`, `Query` and `Json` rejections read the same as in Rust.

/// Why a text is not a UUID, as `uuid::Error`'s kinds.
export type UuidError =
  | { kind: "char"; character: string; index: number }
  | { kind: "simple_length"; len: number }
  | { kind: "byte_length"; len: number }
  | { kind: "group_count"; count: number }
  | { kind: "group_length"; group: number; len: number }
  | { kind: "length"; len: number }
  | { kind: "invalid_utf8" }
  | { kind: "other" };

const GROUP_LENGTHS = [8, 4, 4, 4, 12] as const;
const BLOCK_STARTS = [0, 9, 14, 19, 24] as const;
const encoder = new TextEncoder();

function isHex(byte: number): boolean {
  return (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x46) || (byte >= 0x61 && byte <= 0x66);
}

function hexOf(bytes: Uint8Array): string | null {
  let out = "";
  for (const b of bytes) {
    if (!isHex(b)) return null;
    out += String.fromCharCode(b | 0x20);
  }
  return out;
}

function format(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isUrnPrefix(bytes: Uint8Array): boolean {
  if (bytes.length < 9) return false;
  let text = "";
  for (let i = 0; i < 9; i += 1) text += String.fromCharCode((bytes[i] ?? 0) | 0x20);
  // `eq_ignore_ascii_case`: only ASCII letters fold; `:` | 0x20 is `:` again.
  return text === "urn:uuid:" && bytes[3] === 0x3a && bytes[8] === 0x3a;
}

type Requested = "any" | "hyphenated";

/// `Uuid::parse_str`: simple, hyphenated, braced or URN text (the `urn:uuid:` prefix in any ASCII case).
/// Returns the hyphenated lower-case form, or the error.
export function parseUuid(input: string): string | UuidError {
  const bytes = encoder.encode(input);
  const len = bytes.length;
  if (len === 32) {
    const hex = hexOf(bytes);
    return hex === null ? intoErr(bytes, "any") : format(hex);
  }
  let inner: Uint8Array | null = null;
  if (len === 36) inner = bytes;
  else if (len === 38 && bytes[0] === 0x7b && bytes[37] === 0x7d) inner = bytes.subarray(1, 37);
  else if (len === 45) {
    if (!isUrnPrefix(bytes)) return intoErr(bytes, "any");
    inner = bytes.subarray(9);
  }
  if (inner === null) return intoErr(bytes, "any");
  if (inner[8] !== 0x2d || inner[13] !== 0x2d || inner[18] !== 0x2d || inner[23] !== 0x2d) {
    return intoErr(inner, "hyphenated");
  }
  const hex = hexOf(
    Uint8Array.from([...inner.subarray(0, 8), ...inner.subarray(9, 13), ...inner.subarray(14, 18), ...inner.subarray(19, 23), ...inner.subarray(24)]),
  );
  return hex === null ? intoErr(inner, "hyphenated") : format(hex);
}

/// `InvalidUuid::into_err`: the detailed error for a text that failed to parse.
function intoErr(bytes: Uint8Array, requested: Requested): UuidError {
  if (bytes.length === 0 || bytes.length > 45) return { kind: "length", len: bytes.length };
  let input: string;
  try {
    input = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { kind: "invalid_utf8" };
  }
  let start = 0;
  let end = bytes.length;
  let kind: "any" | "hyphenated" | "braced" | "urn" = requested;
  if (requested === "any" && bytes.length >= 2 && bytes[0] === 0x7b && bytes[bytes.length - 1] === 0x7d) {
    start = 1;
    end = bytes.length - 1;
    kind = "braced";
  } else if (requested === "any" && isUrnPrefix(bytes)) {
    start = 9;
    kind = "urn";
  }
  let hyphens = 0;
  const groupBounds = [0, 0, 0, 0];
  const slice = new TextDecoder().decode(bytes.subarray(start, end));
  let index = 0;
  for (const ch of slice) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x80 && isHex(code)) {
      // a hex digit
    } else if (ch === "-") {
      if (kind === "any") kind = "hyphenated";
      if (hyphens < 4) groupBounds[hyphens] = index;
      hyphens += 1;
    } else {
      return { kind: "char", character: ch, index: index + start };
    }
    index += encoder.encode(ch).length;
  }
  if (kind === "any") return { kind: "length", len: encoder.encode(input).length };
  if (hyphens !== 4) return { kind: "group_count", count: hyphens + 1 };
  for (let i = 0; i < 4; i += 1) {
    if (groupBounds[i] !== (BLOCK_STARTS[i + 1] ?? 0) - 1) {
      return { kind: "group_length", group: i, len: (groupBounds[i] ?? 0) - (BLOCK_STARTS[i] ?? 0) };
    }
  }
  return { kind: "group_length", group: 4, len: end - start - BLOCK_STARTS[4] };
}

/// `uuid::Error`'s Display text.
export function describeUuidError(error: UuidError): string {
  switch (error.kind) {
    case "char":
      return `invalid character: found \`${error.character}\` at ${error.index}`;
    case "simple_length":
      return `invalid length: expected length 32 for simple format, found ${error.len}`;
    case "byte_length":
      return `invalid length: expected 16 bytes, found ${error.len}`;
    case "group_count":
      return `invalid group count: expected 5, found ${error.count}`;
    case "group_length":
      return `invalid group length in group ${error.group}: expected ${GROUP_LENGTHS[error.group] ?? 0}, found ${error.len}`;
    case "length":
      return `invalid length: found ${error.len}`;
    case "invalid_utf8":
      return "non-UTF8 input";
    case "other":
      return "failed to parse a UUID";
  }
}

/// The `Display` of the error `Uuid::parse_str(input)` gives, or `undefined` when `input` is a UUID.
export function uuidErrorText(input: string): string | undefined {
  const parsed = parseUuid(input);
  return typeof parsed === "string" ? undefined : describeUuidError(parsed);
}
