// Does the shared content fit this client's schema? The names a newer client wrote that this one does not know,
// and their count, for the host's notice; null = it fits (the editor can take over again).
import type * as Y from "yjs";
import { pmSchema } from "../../schema/pm";
import { MAX_Y_DEPTH, TOO_DEEP, yFragmentToJSON } from "../../schema/yjson";
import type { SchemaMismatchInfo } from "../types";

type Tally = Map<string, number>;
type BlockTally = { nodes: Tally; marks: Tally };
/** Per top-level block, so a locked page with thousands of blocks re-walks only the blocks a change touched. */
export type ProblemCache = WeakMap<object, BlockTally>;

const bump = (t: Tally, name: string, n = 1) => t.set(name, (t.get(name) ?? 0) + n);
const isText = (c: unknown): c is Y.XmlText => typeof (c as Y.XmlText).toDelta === "function";
const isElement = (c: unknown): c is Y.XmlElement => typeof (c as Y.XmlElement).nodeName === "string";

function markKeys(t: Y.XmlText, out: BlockTally) {
  const marks = pmSchema().marks;
  for (const d of t.toDelta() as { attributes?: Record<string, unknown> }[]) {
    for (const key of Object.keys(d.attributes ?? {})) {
      const name = key.split("--")[0];
      if (name !== "ychange" && !Object.hasOwn(marks, name!)) bump(out.marks, name!);
    }
  }
}

/** Content nested past MAX_Y_DEPTH counts as one unknown TOO_DEEP node (the lock shows it; nothing recurses on). */
function walk(c: unknown, out: BlockTally, depth: number) {
  if (isText(c)) return markKeys(c, out);
  if (!isElement(c)) return;
  if (depth > MAX_Y_DEPTH) return bump(out.nodes, TOO_DEEP);
  if (!Object.hasOwn(pmSchema().nodes, c.nodeName)) bump(out.nodes, c.nodeName);
  for (const k of c.toArray()) walk(k, out, depth + 1);
}

function tallyOf(block: object, cache: ProblemCache): BlockTally {
  const hit = cache.get(block);
  if (hit) return hit;
  const t: BlockTally = { nodes: new Map(), marks: new Map() };
  walk(block, t, 1);
  cache.set(block, t);
  return t;
}

function fits(frag: Y.XmlFragment): boolean {
  try {
    pmSchema().nodeFromJSON(yFragmentToJSON(frag)).check();
    return true;
  } catch {
    return false;
  }
}

const sum = (t: Tally) => [...t.values()].reduce((a, b) => a + b, 0);
const add = (into: Tally, from: Tally) => from.forEach((n, name) => bump(into, name, n));

/** Pass the same `cache` across calls and drop the blocks that changed from it in between. */
export function fragmentProblem(frag: Y.XmlFragment, cache: ProblemCache = new WeakMap()): SchemaMismatchInfo | null {
  const all: BlockTally = { nodes: new Map(), marks: new Map() };
  for (const block of frag.toArray()) {
    const t = tallyOf(block, cache);
    add(all.nodes, t.nodes);
    add(all.marks, t.marks);
  }
  if (!all.nodes.size && !all.marks.size && fits(frag)) return null;
  return { nodes: [...all.nodes.keys()].toSorted(), marks: [...all.marks.keys()].toSorted(), count: sum(all.nodes) + sum(all.marks) };
}
