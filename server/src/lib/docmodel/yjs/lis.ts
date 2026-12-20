// Longest increasing subsequence: the anchors a minimal edit keeps in place.

/** The longest subsequence of `pairs` (sorted by [0]) whose [1] is strictly increasing. */
export function longestIncreasing(pairs: readonly (readonly [number, number])[]): [number, number][] {
  const tails: number[] = [];
  const prev: (number | undefined)[] = [];
  for (let k = 0; k < pairs.length; k++) {
    const j = (pairs[k] as readonly [number, number])[1];
    // `partition_point`: the first tail whose pair's [1] is not below `j`.
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const p = pairs[tails[mid] as number];
      if (p !== undefined && p[1] < j) lo = mid + 1;
      else hi = mid;
    }
    prev.push(lo > 0 ? tails[lo - 1] : undefined);
    if (lo < tails.length) tails[lo] = k;
    else tails.push(k);
  }
  const out: [number, number][] = [];
  let cur = tails[tails.length - 1];
  while (cur !== undefined) {
    const p = pairs[cur];
    if (p !== undefined) out.push([p[0], p[1]]);
    cur = prev[cur];
  }
  out.reverse();
  return out;
}
