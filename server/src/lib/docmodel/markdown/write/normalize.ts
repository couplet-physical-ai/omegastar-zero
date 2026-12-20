// Inline content before writing. Newlines become hard breaks, and atoms lose marks they cannot carry.
// Edge whitespace moves outside `**`/`_`/`~~` spans because Markdown cannot express it.
import { Node } from "../../model.ts";
import type { Mark } from "../../model.ts";
import { mergeText } from "../../norm.ts";
import { isWhitespace, trimEnd, trimStart } from "../../rs.ts";
import { DELIMITED } from "./inline.ts";

export function isBreak(n: Node): boolean {
  return n.type === "hardBreak";
}

/** Newlines become hard breaks, hard breaks and atoms lose marks they cannot carry, edge whitespace is hoisted. */
export function normalize(nodes: readonly Node[]): Node[] {
  const out: Node[] = [];
  for (const orig of nodes) {
    const n = orig.clone();
    if (isBreak(n)) {
      n.marks = [];
    } else if (!n.isText()) {
      n.marks = n.marks.filter((m) => m.type !== "code");
    }
    const t = n.text;
    if (t !== undefined && (t.includes("\n") || t.includes("\r"))) {
      splitLines(t, n.marks, out);
    } else {
      out.push(n);
    }
  }
  let merged = mergeText(out);
  if (!merged.some(edgeSpace)) return merged;
  for (let pass = 0; pass < 2; pass++) {
    for (const mark of DELIMITED) {
      merged = hoist(merged, mark, Side.Leading);
      merged = hoist(merged, mark, Side.Trailing);
    }
  }
  return mergeText(merged);
}

/** The first code point of `s` (or `""`). */
function first(s: string): string {
  return s.length === 0 ? "" : String.fromCodePoint(s.codePointAt(0) as number);
}

/** The last code point of `s` (or `""`). */
function last(s: string): string {
  const n = s.length;
  if (n === 0) return "";
  const lo = s.charCodeAt(n - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && n >= 2) {
    const hi = s.charCodeAt(n - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return s.slice(n - 2);
  }
  return s.slice(n - 1);
}

/** A delimited span's text starting or ending with whitespace (the only thing hoisting changes). */
function edgeSpace(n: Node): boolean {
  const t = n.text;
  const edge = t !== undefined && t !== "" && (isWhitespace(first(t)) || isWhitespace(last(t)));
  return edge && DELIMITED.some((k) => has(n, k));
}

function splitLines(t: string, marks: readonly Mark[], out: Node[]): void {
  const lines = t.split(/[\n\r]/);
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) out.push(Node.element("hardBreak", {}, []));
    const line = lines[i] as string;
    if (line !== "") out.push(Node.text(line, marks.map((m) => m.clone())));
  }
}

export function has(n: Node, kind: string): boolean {
  return n.marks.some((m) => m.type === kind);
}

/** Which end of a run. */
type Side = "Leading" | "Trailing";
const Side = {
  Leading: "Leading",
  Trailing: "Trailing",
  from(b: boolean): Side {
    return b ? "Leading" : "Trailing";
  },
} as const;

/** Moves whitespace at the start (or end) of every run of `kind` out of the run. */
function hoist(input: Node[], kind: string, leading: Side): Node[] {
  const nodes = leading === Side.Trailing ? input.toReversed() : input;
  const out: Node[] = [];
  let inRun = false;
  for (const n of nodes) {
    if (has(n, kind) && !inRun && n.isText()) {
      const cut = peel(n, kind, leading);
      if (cut !== undefined) out.push(cut);
    }
    const keep = n.text !== "";
    inRun = has(n, kind) && keep;
    if (keep) out.push(n);
  }
  if (leading === Side.Trailing) out.reverse();
  return out;
}

/** Cuts the leading (or trailing) whitespace off a text node and returns it without mark `kind`. */
function peel(n: Node, kind: string, leading: Side): Node | undefined {
  const t = n.text ?? "";
  const core = leading === Side.Leading ? trimStart(t) : trimEnd(t);
  const ws = leading === Side.Leading ? t.slice(0, t.length - core.length) : t.slice(core.length);
  const marks = n.marks.filter((m) => m.type !== kind).map((m) => m.clone());
  const cut = ws !== "" ? Node.text(ws, marks) : undefined;
  n.text = core;
  return cut;
}
