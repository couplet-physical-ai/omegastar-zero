// When a holder is at stake, choose the heaviest in-order run of pairs.
// A holder outweighs every other block, so readable siblings are recreated around it instead of reducing it.
import type { Kids } from "../kids.ts";
import type { Cx } from "../write.ts";
import { holds } from "./keep.ts";

/** (old child, new index) pairs. */
type Pairs = readonly (readonly [number, number])[];

/** The anchors among the equal pairs `exact` and the `displaced` holder pairs (old child, new index). */
export function heaviest(
  cx: Cx,
  kids: Kids,
  [exact, displaced]: [Pairs, Pairs],
  depth: number,
): [number, number][] {
  const heavy = kids.kids.length + 1;
  const weighted: [number, number, number][] = displaced.map(([k, j]): [number, number, number] => [k, j, heavy]);
  for (const [k, j] of exact) {
    if (displaced.some((p) => p[0] === k && p[1] === j)) continue;
    const w = holds(cx, kids, [k, depth]) ? heavy : 1;
    weighted.push([k, j, w]);
  }
  return heaviestIncreasing(weighted);
}

/**
 * The subsequence strictly increasing in both coordinates with the largest total weight (Fenwick tree of best
 * prefixes over the second coordinate: O(n log n)).
 */
export function heaviestIncreasing(pairs: [number, number, number][]): [number, number][] {
  pairs.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let width = 0;
  for (const p of pairs) width = Math.max(width, p[1] + 1);
  const tree: Entry[] = Array.from({ length: width + 1 }, (): Entry => [0, undefined]);
  const prev: (number | undefined)[] = [];
  let best: Entry = [0, undefined];
  pairs.forEach(([, j, w], i) => {
    const [score, before] = prefixMax(tree, j);
    prev.push(before);
    const here: Entry = [score + w, i];
    raise(tree, j + 1, here);
    if (here[0] > best[0]) best = here;
  });
  const out: [number, number][] = [];
  let cur = best[1];
  while (cur !== undefined) {
    const p = pairs[cur];
    if (p !== undefined) out.push([p[0], p[1]]);
    cur = prev[cur];
  }
  out.reverse();
  return out;
}

/** A best prefix: its total weight and the index of its last pair. */
type Entry = [number, number | undefined];

/** The best entry among positions `1..=n` (second coordinates below `n`). */
function prefixMax(tree: readonly Entry[], n: number): Entry {
  let best: Entry = [0, undefined];
  while (n > 0) {
    const e = tree[n];
    if (e !== undefined && e[0] > best[0]) best = e;
    n &= n - 1;
  }
  return best;
}

function raise(tree: Entry[], n: number, v: Entry): void {
  for (;;) {
    const e = tree[n];
    if (e === undefined) return;
    if (v[0] > e[0]) tree[n] = v;
    n += n & -n;
  }
}
