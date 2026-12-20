// pulldown-cmark 0.13.6 (MIT).
//! Expansions of HTML5 entities

// The `entities` package provides the HTML5 named character references used by pulldown-cmark.
// Only the exact `name;` form matches. Legacy names without `;` are never accepted.
// The scanner looks up a name only when a semicolon follows.
import { DecodingMode, HtmlEntityDecoder } from "entities/decode";

const UNITS: number[] = [];
// The decoder emits each UTF-16 code unit of the replacement as its own callback.
const DECODER = new HtmlEntityDecoder((unit) => {
  UNITS.push(unit);
});

/**
 * `get_entity`: the expansion of the entity named by `bytes` (without `&` and `;`), or `undefined`.
 * Exact byte match, like Rust's binary search over the sorted table.
 */
export function getEntity(bytes: Uint8Array): string | undefined {
  // Names are ASCII alphanumeric and at most 31 bytes; anything else cannot match.
  if (bytes.length === 0 || bytes.length > 32) return undefined;
  let name = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number;
    if (!((b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a))) return undefined;
    name += String.fromCharCode(b);
  }
  UNITS.length = 0;
  DECODER.startEntity(DecodingMode.Strict);
  let consumed = DECODER.write(`${name};`, 0);
  if (consumed < 0) consumed = DECODER.end();
  // The count includes the `&` before the name. Only a reference that consumed the whole `&name;` is this
  // entity (not a shorter prefix of it).
  if (consumed !== name.length + 2 || UNITS.length === 0) return undefined;
  return String.fromCharCode(...UNITS);
}
