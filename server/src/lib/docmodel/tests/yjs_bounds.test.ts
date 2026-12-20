// Hostile-size bounds for the Yjs writer and block ops (review 1 findings 11, 12, 16): time and peak memory.
// One test, so nothing else runs in this process while the peak (Linux `VmHWM`, reset per step) is measured.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import * as Y from "yjs";
import { BlockOp, type Doc, FRAGMENT, OpError, applyOps, applyToDoc, readY, validate, writeY } from "../index.ts";
import type { Json, JsonObject } from "../json.ts";
import { utf8Len } from "../rs.ts";
import { Clock } from "./cpu_time/mod.ts";

function pad9(i: number): string {
  return String(i).padStart(9, "0");
}

function para(i: number): JsonObject {
  return {
    type: "paragraph",
    attrs: { blockId: `p${pad9(i)}` },
    content: [
      { type: "text", text: `Paragraph ${i} with ` },
      { type: "text", text: "bold", marks: [{ type: "bold" }] },
    ],
  };
}

function page(n: number): Doc {
  return validate({ type: "doc", content: Array.from({ length: n }, (_, i) => para(i)) });
}

function ydoc(): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  return [y, f];
}

/** `Result<T, OpError>` as `[value, error]`; any other thrown error propagates. */
function attempt<T>(f: () => T): [T | undefined, OpError | undefined] {
  try {
    return [f(), undefined];
  } catch (e) {
    if (e instanceof OpError) return [undefined, e];
    throw e;
  }
}

function assertPeak(label: string, peak: number | undefined, mb: number): void {
  if (peak !== undefined && !(peak <= mb)) throw new Error(`${label}: peak +${peak.toFixed(1)} MB > ${mb} MB`);
}

function ops(v: Json[]): BlockOp[] {
  return v.map((o) => BlockOp.fromJson(o));
}

function rssKb(key: string): number | undefined {
  let s: string;
  try {
    s = readFileSync("/proc/self/status", "utf8");
  } catch {
    return undefined;
  }
  const l = s.split("\n").find((x) => x.startsWith(key));
  const v = l?.split(/\s+/).filter((x) => x !== "")[1];
  if (v === undefined || !/^\d+$/.test(v)) return undefined;
  return Number(v);
}

/** Runs `f`; returns its result, the time it took and the peak resident memory it added (MB, when measurable). */
function measure<T>(label: string, f: () => T): [T, Bounded, number | undefined] {
  let reset: boolean;
  try {
    writeFileSync("/proc/self/clear_refs", "5");
    reset = true;
  } catch {
    reset = false;
  }
  const base = rssKb("VmRSS:");
  const t = Clock.start();
  const out = f();
  const took = t.elapsed();
  const wall = t.wall();
  const p = rssKb("VmHWM:");
  const peak = reset && p !== undefined && base !== undefined ? Math.max(0, p - base) / 1024 : undefined;
  const mb = peak === undefined ? "?" : peak.toFixed(1);
  console.error(
    `BOUND ${label.padEnd(48)} ${`${took.toFixed(3)}ms`.padStart(12)} CPU ${`${wall.toFixed(3)}ms`.padStart(12)} wall  peak +${mb} MB`,
  );
  return [out, { took, wall }, peak];
}

interface Bounded {
  took: number;
  wall: number;
}

/** CPU time (the bound) and wall time (ceiling ten times the bound), in ms. */
/** Generous for a loaded debug build; the quadratic versions took minutes. */
function assertTime(label: string, t: Bounded, secs: number): void {
  if (!(t.took <= secs * 1000)) throw new Error(`${label}: ${t.took.toFixed(3)}ms CPU > ${secs} s`);
  if (!(t.wall <= secs * 10 * 1000)) throw new Error(`${label}: ${t.wall.toFixed(3)}ms wall > ${secs * 10} s`);
}

function bigParagraphs(): void {
  for (const mb of [1, 4]) {
    const size = mb << 20;
    const doc = validate({
      type: "doc",
      content: [
        { type: "paragraph", attrs: { blockId: "bigpara001" }, content: [{ type: "text", text: "a".repeat(size) }] },
      ],
    });
    const [y, f] = ydoc();
    y.transact(() => writeY(f, doc));
    const edit = ops([{ op: "replace_text", block_id: "bigpara001", find: "aaaa", replace: "b" }]);
    let label = `apply_to_doc replace_text ${mb} MB paragraph`;
    let [r, took, peak] = measure(label, () => attempt((): unknown => applyToDoc(doc, new Map(), edit)));
    if (r[1] !== undefined) throw new Error(r[1].toString());
    assertTime(label, took, 2.0 * mb);
    assertPeak(label, peak, 12.0 * mb);
    label = `apply_ops replace_text ${mb} MB paragraph (Yjs)`;
    [r, took, peak] = measure(label, () => attempt((): unknown => applyOps(f, edit)));
    if (r[1] !== undefined) throw new Error(r[1].toString());
    assertTime(label, took, 3.0 * mb);
    assertPeak(label, peak, 40.0 * mb);
    const text = readY(f).blocks()[0]?.plainText() ?? "";
    expect(text.startsWith("baaa") && utf8Len(text) === size - 3).toBe(true);
  }
}

function bigPages(): void {
  for (const n of [20_000, 60_000]) {
    const doc = page(n);
    const [y, f] = ydoc();
    let label = `write_y ${n} blocks into an empty page`;
    let [, took] = measure(label, () => y.transact(() => writeY(f, doc)));
    assertTime(label, took, n <= 20_000 ? 3.0 : 10.0);
    const mid = `p${pad9(Math.floor(n / 2))}`;
    const edit = ops([{ op: "replace_text", block_id: mid, find: "with", replace: "WITH" }]);
    label = `apply_ops one block of ${n}`;
    let r: [unknown, OpError | undefined];
    [r, took] = measure(label, () => attempt(() => applyOps(f, edit)));
    if (r[1] !== undefined) throw new Error(r[1].toString());
    assertTime(label, took, n <= 20_000 ? 6.0 : 20.0);
    const missing = ops([{ op: "delete", block_id: "nonexistent-block-id-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" }]);
    label = `BlockNotFound on ${n} blocks`;
    [r, took] = measure(label, () => attempt(() => applyToDoc(doc, new Map(), missing)));
    expect(r[1]).toBeDefined();
    assertTime(label, took, 1.0);
  }
}

describe("tests", () => {

  test(
    "hostile_sizes_stay_bounded",
    () => {
      bigPages();
      bigParagraphs();
    },
    1_800_000,
  );
});
