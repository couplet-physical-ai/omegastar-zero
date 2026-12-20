/**
 * Sibling order keys, fractional indexing over base 62.
 * `between(a, b)` is a key that sorts strictly between `a` and `b` byte-wise,
 * so placing a page rewrites no sibling.
 *
 * The keys come from `fractional-indexing` with its default alphabet (base-62 digits,
 * A-Z/a-z heads), the same keys the Rust code made. The glue keeps what the library
 * does not do: it refuses digits outside base 62 and bounds out of order (the library
 * would swap them), and answers 400 `docs_position_invalid`.
 */
import { generateKeyBetween } from "fractional-indexing";

import { OmzError } from "../../../core/index.ts";

/** The smallest integer part; a key equal to it leaves no room below. */
const SMALLEST_INT = "A00000000000000000000000000";

function bad(why: string): OmzError {
  return OmzError.badRequest("docs_position_invalid", `order key: ${why}`);
}

/** A key `between` accepts and could have made. */
export function isValid(key: string): boolean {
  if (key === SMALLEST_INT || !/^[A-Za-z][0-9A-Za-z]*$/.test(key)) {
    return false;
  }
  const head = key.charCodeAt(0);
  const len = head >= 0x61 ? head - 0x61 + 2 : 0x5a - head + 2;
  return len <= key.length && !(key.length > len && key.endsWith("0"));
}

function validated(key: string | null): string | null {
  if (key !== null && !isValid(key)) {
    throw bad(`invalid position \`${key}\``);
  }
  return key;
}

/** A key after `a` (null: the first) and before `b` (null: the last). */
export function between(a: string | null, b: string | null): string {
  const va = validated(a);
  const vb = validated(b);
  if (va !== null && vb !== null && va >= vb) {
    throw bad("positions out of order");
  }
  try {
    return generateKeyBetween(va, vb);
  } catch (e) {
    throw bad(e instanceof Error ? e.message : String(e));
  }
}

/**
 * `n` increasing keys after `a`, and before `b` when given, for bulk inserts such as copies.
 * A loop over `between`: `generateNKeysBetween` spreads the keys differently.
 */
export function manyAfter(a: string | null, b: string | null, n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = out.length > 0 ? (out[out.length - 1] ?? null) : a;
    out.push(between(prev, b));
  }
  return out;
}
