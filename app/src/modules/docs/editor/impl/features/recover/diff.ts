// Which characters two versions of a block's text share: Myers' O(ND) diff after trimming the common ends. It runs
// on code points, so a match never pairs half of one emoji with half of another.

type Seq = Int32Array;

function snake(a: Seq, b: Seq, x: number, y: number): number {
  let i = x;
  while (i < a.length && i - x + y < b.length && a[i] === b[i - x + y]) i += 1;
  return i;
}

/** One round of edits; true once the end is reached. `v[off + k]` is the furthest x on diagonal k. */
function step(a: Seq, b: Seq, v: Int32Array, d: number, off: number): boolean {
  for (let k = -d; k <= d; k += 2) {
    const down = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!);
    const x0 = down ? v[off + k + 1] : v[off + k - 1]! + 1;
    const x = snake(a, b, x0!, x0! - k);
    v[off + k] = x;
    if (x >= a.length && x - k >= b.length) return true;
  }
  return false;
}

function forward(a: Seq, b: Seq, max: number): Int32Array[] | null {
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice());
    if (step(a, b, v, d, max + 1)) return trace;
  }
  return null;
}

function backtrack(a: Seq, b: Seq, trace: Int32Array[], off: number): Int32Array {
  const out = new Int32Array(a.length).fill(-1);
  let x = a.length;
  let y = b.length;
  for (let d = trace.length - 1; d > 0; d -= 1) {
    const v = trace[d];
    const k = x - y;
    const pk = k === -d || (k !== d && v![off + k - 1]! < v![off + k + 1]!) ? k + 1 : k - 1;
    const px = v![off + pk];
    for (; x > px! && y > px! - pk; x -= 1, y -= 1) out[x - 1] = y - 1;
    x = px!;
    y = px! - pk;
  }
  for (; x > 0 && y > 0; x -= 1, y -= 1) out[x - 1] = y - 1;
  return out;
}

function ends(a: Seq, b: Seq): [number, number] {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p += 1;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s += 1;
  return [p, s];
}

function stitch(n: number, m: number, [p, s]: [number, number], mid: Int32Array): Int32Array {
  const out = new Int32Array(n);
  for (let i = 0; i < n; i += 1) {
    if (i < p) out[i] = i;
    else if (i >= n - s) out[i] = i - n + m;
    else out[i] = mid[i - p]! < 0 ? -1 : mid[i - p]! + p;
  }
  return out;
}

/** For each index of `a`, the index of `b` it stays at in a shortest edit script, or -1; null past `max` edits. */
export function matches(a: Seq, b: Seq, max: number): Int32Array | null {
  const [p, s] = ends(a, b);
  const ma = a.subarray(p, a.length - s);
  const mb = b.subarray(p, b.length - s);
  const limit = Math.min(max, ma.length + mb.length);
  const trace = forward(ma, mb, limit);
  return trace ? stitch(a.length, b.length, [p, s], backtrack(ma, mb, trace, limit + 1)) : null;
}
