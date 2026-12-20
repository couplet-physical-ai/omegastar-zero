// Which node types `repair` can create empty-with-defaults (ProseMirror `createAndFill`), at each depth: a type
// whose required content needs more levels than are left under `MAX_DEPTH` cannot be created there.
import { schema } from "../schema.ts";
import type { NodeSpec, Schema } from "../schema.ts";
import { MAX_DEPTH } from "../limits.ts";

/** `FILL[d][t]`: a node of type `t` can be created at depth `d` (doc = 1). Built on first use. */
let FILL: boolean[][] | undefined;

/** True when a node of type `t` can be created, with its required content, at depth `depth`. */
export function fillableAt(t: number, depth: number): boolean {
  FILL ??= fillTable(schema());
  return FILL[depth]?.[t] ?? false;
}

function fillTable(s: Schema): boolean[][] {
  const base = fillableTypes(s);
  const table: boolean[][] = [];
  for (let d = 0; d < MAX_DEPTH + 2; d++) table.push(Array.from({ length: s.nodes.length }, () => false));
  for (let d = MAX_DEPTH; d >= 1; d--) {
    const below = table[d + 1] ?? [];
    table[d] = s.nodes.map((spec, t) => (base[t] ?? false) && fitsAt(spec, d, below));
  }
  return table;
}

/** The node's own content can be completed with nodes creatable one level below (none below `MAX_DEPTH`). */
function fitsAt(spec: NodeSpec, depth: number, below: readonly boolean[]): boolean {
  const c = spec.content;
  if (c === undefined) return true;
  if (c.allowsEmpty()) return true;
  return depth < MAX_DEPTH && c.fillEnd(c.start(), (x: number) => below[x] ?? false) !== undefined;
}

function fillableTypes(s: Schema): boolean[] {
  const f = Array.from({ length: s.nodes.length }, () => false);
  let changed = true;
  while (changed) {
    changed = false;
    s.nodes.forEach((spec, t) => {
      if (f[t] === false && canFill(spec, f)) {
        f[t] = true;
        changed = true;
      }
    });
  }
  return f;
}

function canFill(spec: NodeSpec, known: readonly boolean[]): boolean {
  if (spec.hasRequired()) return false;
  const c = spec.content;
  if (c === undefined) return !spec.isText();
  return c.allowsEmpty() || c.fillEnd(c.start(), (x: number) => known[x] ?? false) !== undefined;
}
