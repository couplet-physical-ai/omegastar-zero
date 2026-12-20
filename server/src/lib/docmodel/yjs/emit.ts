// New Yjs content from model nodes: elements, attributes (null is never stored), and marked text runs.
// Insert children at index 0 from back to front, so building a node costs O(children), not O(children²).
//
// Write inside `frag.doc.transact(...)`; Yjs joins the caller's transaction.
// Write each element first, then attributes in key order, then children, matching yrs.
// Each text run uses one `XmlText` with its marks as formatting.
import * as Y from "yjs";
import * as json from "../json.ts";
import type { Json } from "../json.ts";
import type { Mark, Node } from "../model.ts";
import { getAttribute, hasAttribute } from "./values.ts";
import { valueFits } from "./write/deep.ts";

/** Largest integer JS represents exactly (`Number.MAX_SAFE_INTEGER`). */
export const MAX_SAFE = 9_007_199_254_740_991;

/** Inserts `node` as an element at `index` of `parent` (clamped to the parent's length). */
export function insertNode(parent: Y.XmlFragment, index: number, node: Node): Y.XmlElement {
  const at = Math.min(index, parent.length);
  const el = new Y.XmlElement(node.type);
  parent.insert(at, [el]);
  for (const [k, v] of json.entries(node.attrs)) setAttr(el, k, v);
  insertChildren(el, 0, node.content);
  return el;
}

/** Inserts `content` (text nodes grouped into one `XmlText` per run, other nodes as elements) at `index`. */
export function insertChildren(el: Y.XmlFragment, index: number, content: readonly Node[]): void {
  const gs = groups(content);
  for (let g = gs.length - 1; g >= 0; g--) {
    const group = gs[g] as Group;
    if (group.kind === "Text") insertRun(el, index, group.run);
    else insertNode(el, index, group.node);
  }
}

type Group = { kind: "Text"; run: readonly Node[] } | { kind: "Node"; node: Node };

function groups(content: readonly Node[]): Group[] {
  const out: Group[] = [];
  let i = 0;
  while (i < content.length) {
    const start = i;
    while (i < content.length && (content[i] as Node).isText()) i += 1;
    if (i > start) {
      out.push({ kind: "Text", run: content.slice(start, i) });
    } else {
      out.push({ kind: "Node", node: content[i] as Node });
      i += 1;
    }
  }
  return out;
}

/** One `XmlText` at `index` holding the text nodes of `run`, each with its marks. */
export function insertRun(el: Y.XmlFragment, index: number, run: readonly Node[]): Y.XmlText {
  const xt = new Y.XmlText();
  el.insert(Math.min(index, el.length), [xt]);
  for (const n of run) {
    xt.insert(xt.length, n.text ?? "", markAttrs(n.marks));
  }
  return xt;
}

/**
 * Sets one attribute. Null removes it; y-prosemirror does not store null.
 * A value too deep for yrs to delete in `write/deep` remains unchanged.
 */
export function setAttr(el: Y.XmlElement, k: string, v: Json): void {
  const stored = hasAttribute(el, k);
  if (stored && !valueFits(getAttribute(el, k))) return;
  if (v === null) {
    if (stored) el.removeAttribute(k);
    return;
  }
  const any = jsonToAny(v);
  if (any !== undefined) el.setAttribute(k, any as string);
}

/** Marks as text formatting attributes: `{bold: {}}`, `{link: {href}}`. */
export function markAttrs(marks: readonly Mark[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const m of marks) {
    const attrs: Record<string, unknown> = {};
    for (const [k, v] of json.entries(m.attrs)) {
      const a = jsonToAny(v);
      if (a !== undefined) setOwn(attrs, k, a);
    }
    setOwn(out, m.type, attrs);
  }
  return out;
}

function setOwn(o: Record<string, unknown>, k: string, v: unknown): void {
  if (k === "__proto__") Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true });
  else o[k] = v;
}

/**
 * Converts JSON to a Yjs value. Safe integers stay integers because JavaScript reads numbers.
 * Larger integers are written as floats. The encoder never writes `BigInt`, which editor attr checks reject.
 * JavaScript represents all numbers as floats. A `JsonFloat` or raw big integer writes its numeric value.
 */
export function jsonToAny(v: Json): unknown {
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (json.isNumber(v)) return json.asF64(v);
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    for (const x of v) {
      const a = jsonToAny(x);
      if (a === undefined) return undefined;
      out.push(a);
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of json.entries(v)) {
    const a = jsonToAny(x);
    if (a === undefined) return undefined;
    setOwn(out, k, a);
  }
  return out;
}
