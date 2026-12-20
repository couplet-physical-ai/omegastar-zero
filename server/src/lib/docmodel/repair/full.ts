// `repair` truncates caller trees nested beyond its read limit and reports the first cut as `Damage.cut`.
// Pruning frees one level at a time, so it does not recurse through input depth.
import type { Node } from "../model.ts";
import { NewIds, repairCounted } from "../repair.ts";
import { MAX_DEPTH } from "../limits.ts";
import { Damage } from "../yjs/damage.ts";
import { PageRead } from "../yjs/mod.ts";

/**
 * Input nesting `repair` never reads: known nodes stop at `MAX_DEPTH`, unknown ones unwrap until `2 * MAX_DEPTH`.
 * A function, not a module constant, so import cycles through `validate.ts` cannot read it before it is set.
 */
function maxInputDepth(): number {
  return 2 * MAX_DEPTH + 1;
}

/**
 * Returns the repaired document with its changes and omissions.
 * `damage.cut` identifies the first input node beyond the read limit; it is absent for trees built by document readers.
 * The report also includes attribute and U+0000 counts. Aliases are empty.
 */
export function repairFull(root: Node): PageRead {
  const [doc, fixes] = repairCounted(root, NewIds.Random);
  const damage = new Damage();
  damage.addFixes(fixes);
  return new PageRead(doc, new Map(), damage);
}

/** Cuts `root` below `MAX_INPUT_DEPTH`; the handle of the first node cut (its block id, else `<type>@<path>`). */
export function prune(root: Node): string | undefined {
  const first = firstCut(root);
  if (first === undefined) return undefined;
  const limit = maxInputDepth();
  const stack: [Node, number][] = [[root, 1]];
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [n, d] = top;
    if (d >= limit) {
      n.content = [];
      continue;
    }
    for (const c of n.content) stack.push([c, d + 1]);
  }
  return first;
}

/** The first node in document order below `MAX_INPUT_DEPTH`, found with a heap stack of (siblings, next index). */
function firstCut(root: Node): string | undefined {
  const limit = maxInputDepth();
  const stack: [readonly Node[], number][] = [[[root], 0]];
  for (;;) {
    const level = stack.length;
    const top = stack[level - 1];
    if (top === undefined) return undefined;
    const n = top[0][top[1]];
    if (n === undefined) {
      stack.pop();
      continue;
    }
    top[1] += 1;
    if (level > limit) return handle(n, stack);
    stack.push([n.content, 0]);
  }
}

/** The node's block id, else `<type>@<child indices from the root, joined by '.'>` (like `Damage.cut` on reads). */
function handle(n: Node, stack: readonly [readonly Node[], number][]): string {
  const id = n.blockId();
  if (id !== undefined) return id;
  const path = stack.slice(1).map(([, at]) => String(Math.max(at - 1, 0)));
  return `${n.type}@${path.join(".")}`;
}
