// For Markdown write-backs, a top-level block is canonical when its Markdown and id remain unchanged.
// Read back only the other blocks, one at a time.
import type { Range } from "../cmark/lib.ts";
import type { Doc, Node } from "../model.ts";
import { fromUtf8, utf8 } from "../rs.ts";

/** `&s[r]` with `str::get` semantics on UTF-8 bytes: `undefined` out of range or off a char boundary. */
function byteSlice(bytes: Uint8Array, r: Range): string | undefined {
  const { start, end } = r;
  if (start > end || end > bytes.length) return undefined;
  const boundary = (i: number): boolean => i === bytes.length || ((bytes[i] as number) & 0xc0) !== 0x80;
  if (!boundary(start) || !boundary(end)) return undefined;
  return fromUtf8(bytes.subarray(start, end));
}

/** `s.trim_matches('\n')`. */
function trimNewlines(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && s.charCodeAt(a) === 10) a++;
  while (b > a && s.charCodeAt(b - 1) === 10) b--;
  return s.slice(a, b);
}

/** For each top-level block of `current`, the new top-level node whose source is the block's markdown unchanged. */
export function sameSource(
  current: Doc,
  chunks: readonly string[],
  next: Node,
  spans: readonly Range[],
  md: string,
): (number | undefined)[] {
  const out: (number | undefined)[] = Array.from({ length: chunks.length }, (): number | undefined => undefined);
  if (spans.length !== next.content.length) return out;
  const tops = new Map<string, number>();
  current.blocks().forEach((b, i) => {
    const id = b.blockId();
    if (id !== undefined) tops.set(id, i);
  });
  let bytes: Uint8Array | undefined;
  for (let j = 0; j < next.content.length; j++) {
    const n = next.content[j] as Node;
    const r = spans[j] as Range;
    const id = n.blockId();
    const i = id === undefined ? undefined : tops.get(id);
    if (i === undefined) continue;
    bytes ??= utf8(md);
    const s = byteSlice(bytes, r);
    const c = chunks[i];
    const same = s !== undefined && c !== undefined && trimNewlines(s) === c;
    if (i < out.length && same && out[i] === undefined) out[i] = j;
  }
  return out;
}

/** The only block a markdown chunk read back to. */
export function single(root: Node): Node | undefined {
  return root.content.length === 1 ? root.content[0] : undefined;
}
