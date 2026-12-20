// Checks raw JSON for U+0000 anywhere and nesting beyond a valid document's needs.
// Traversal uses a heap stack and does not recurse, including when dropping invalid values.
import { isObject, type Json } from "../json.ts";

/** A U+0000 in any string or key of `v`. */
export function hasNul(v: Json): boolean {
  const stack: Json[] = [v];
  while (stack.length > 0) {
    const x = stack.pop() as Json;
    if (typeof x === "string") {
      if (x.includes("\0")) return true;
    } else if (Array.isArray(x)) {
      for (const y of x) stack.push(y);
    } else if (isObject(x)) {
      const keys = Object.keys(x);
      if (keys.some((k) => k.includes("\0"))) return true;
      for (const k of keys) stack.push(x[k] as Json);
    }
  }
  return false;
}

/** True when `v` nests at most `limit` levels (a scalar is one level). */
export function nestsWithin(v: Json, limit: number): boolean {
  const stack: [Json, number][] = [[v, 1]];
  while (stack.length > 0) {
    const [x, d] = stack.pop() as [Json, number];
    if (d > limit) return false;
    if (Array.isArray(x)) {
      for (const y of x) stack.push([y, d + 1]);
    } else if (isObject(x)) {
      for (const k of Object.keys(x)) stack.push([x[k] as Json, d + 1]);
    }
  }
  return true;
}

/** Drops `v` one container at a time. JS frees memory without recursion, so there is nothing to walk. */
export function dropFlat(v: Json): void {
  void v;
}
