// Long seed soaks for document properties, and a JSON shrinker that turns a failing seed into a minimal case.
import type { Json, JsonObject } from "../../json.ts";
import * as json from "../../json.ts";

/** A property check on a JSON document: `undefined` when it holds, else the loss (first line: the JSON path). */
export type Check = (v: Json) => string | undefined;

const U64_MAX = (1n << 64n) - 1n;

/** Rust `str::parse::<u64>()`: an optional `+`, then decimal digits, in range. */
function parseU64(s: string): bigint | undefined {
  if (!/^\+?[0-9]+$/.test(s)) return undefined;
  const v = BigInt(s.startsWith("+") ? s.slice(1) : s);
  return v <= U64_MAX ? v : undefined;
}

function env(k: string, d: bigint): bigint {
  const v = process.env[k];
  return (v === undefined ? undefined : parseU64(v)) ?? d;
}

/** The `i`-th soak seed from `start` (splitmix64). */
export function seed(start: bigint, i: bigint): bigint {
  let z = BigInt.asUintN(64, BigInt.asUintN(64, start + i) * 0x9e3779b97f4a7c15n);
  z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
  return z ^ (z >> 31n);
}

/** Runs `lost` for `DM_SOAK_CASES` seeds from `DM_SOAK_START`, stopping after `DM_SOAK_SECS`; prints every failing seed. */
export function run(lost: (seed: bigint) => string | undefined): bigint {
  const n = env("DM_SOAK_CASES", 200_000n);
  const secs = env("DM_SOAK_SECS", 1080n);
  const start = env("DM_SOAK_START", 1n);
  const t = performance.now();
  const elapsedSecs = (): bigint => BigInt(Math.floor((performance.now() - t) / 1000));
  let ran = 0n;
  let bad = 0n;
  for (let i = 0n; i < n && elapsedSecs() < secs; i++) {
    const s = seed(start, i);
    let line: string;
    ran += 1n;
    try {
      const diff = lost(s);
      if (diff === undefined) continue;
      line = `SOAK-FAIL seed ${s} ${diff.split("\n")[0] ?? ""}`;
    } catch {
      line = `SOAK-PANIC seed ${s}`;
    }
    bad += 1n;
    console.log(line);
  }
  console.log(`SOAK-DONE ran ${ran} failed ${bad} in ${((performance.now() - t) / 1000).toFixed(3)}s`);
  return bad;
}

/** For each seed in `DM_SEEDS` (comma-separated): the loss, then the smallest document that still fails alike. */
export function shrinkSeeds(doc: (seed: bigint) => Json, check: Check): void {
  const seeds = process.env.DM_SEEDS ?? "";
  for (const part of seeds.split(",")) {
    const s = parseU64(part.trim());
    if (s === undefined) continue;
    const v = doc(s);
    const lost = check(v);
    if (lost === undefined) {
      console.log(`SEED ${s}: passes`);
      continue;
    }
    const min = shrink(v, check, lost);
    console.log(`SEED ${s}\n${lost}\nMIN ${json.stringify(min)}\n${check(min) ?? ""}\n`);
  }
}

/** The last segment of the loss's JSON path (`text`, `content`, ...): shrinking keeps this kind of failure. */
function kind(lost: string): string {
  let path = lost.split("\n")[0] ?? "";
  while (path.endsWith(":")) path = path.slice(0, -1);
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

/** Greedily removes nodes, marks, attrs and characters from `v` while `check` still fails with the same kind. */
export function shrink(v: Json, check: Check, lost: string): Json {
  const want = kind(lost);
  for (;;) {
    let next: Json | undefined;
    for (const c of candidates(v)) {
      const l = check(c);
      if (l !== undefined && kind(l) === want) {
        next = c;
        break;
      }
    }
    if (next === undefined) return v;
    v = next;
  }
}

function candidates(v: Json): Json[] {
  if (Array.isArray(v)) {
    const out: Json[] = [];
    for (let i = 0; i < v.length; i++) out.push(...inArray(v, i));
    return out;
  }
  if (json.isObject(v)) {
    const out: Json[] = [];
    for (const [k, child] of json.entries(v)) out.push(...inObject(v, k, child));
    return out;
  }
  return [];
}

function inObject(m: JsonObject, k: string, child: Json): Json[] {
  const withChild = (c: Json): Json => {
    const o = json.clone(m);
    json.set(o, k, c);
    return o;
  };
  const out: Json[] = [];
  if (k !== "type") {
    const c = json.clone(m);
    json.remove(c, k);
    out.push(c);
  }
  if (typeof child === "string") {
    // `char_indices`: remove one code point at a time.
    let i = 0;
    for (const ch of child) {
      out.push(withChild(child.slice(0, i) + child.slice(i + ch.length)));
      i += ch.length;
    }
  }
  for (const c of candidates(child)) out.push(withChild(c));
  return out;
}

const contentOf = (x: Json | undefined): Json[] | undefined => {
  if (x === undefined || !json.isObject(x)) return undefined;
  return json.asArray(json.get(x, "content"));
};

/** Drop element `i`, splice its children (or grandchildren) in its place, or shrink it. */
function inArray(a: Json[], i: number): Json[] {
  const rest = a.map((x) => json.clone(x));
  const [removed] = rest.splice(i, 1);
  const out: Json[] = [rest.map((x) => json.clone(x))];
  const kids: Json[] = (contentOf(removed) ?? []).map((x) => json.clone(x));
  const grandkids: Json[] = [];
  for (const k of kids) {
    const g = contentOf(k);
    if (g !== undefined) grandkids.push(...g.map((x) => json.clone(x)));
  }
  for (const spliced of [kids, grandkids]) {
    if (spliced.length === 0) continue;
    const c = rest.map((x) => json.clone(x));
    c.splice(i, 0, ...spliced);
    out.push(c);
  }
  for (const c of candidates(a[i] as Json)) {
    const b = a.map((x) => json.clone(x));
    b[i] = c;
    out.push(b);
  }
  return out;
}
