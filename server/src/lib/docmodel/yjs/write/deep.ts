// How tall what a Yjs element holds is (children, attribute values, text embeds and formats, nested values),
// measured with a heap stack. yrs deletes, collects and drops recursively, so no subtree taller goes to it.
// (The TS server runs Yjs, which could delete deeper; the limits stay so the same content is refused and kept.)
import * as Y from "yjs";
import { schema } from "../../schema.ts";
import { MAX_DEPTH, MAX_YJS_DELETE_DEPTH } from "../../limits.ts";
import { Budget } from "../budget.ts";
import type { Kid, Kids } from "../kids.ts";
import { Owners, Reader } from "../read.ts";
import { attributes, getAttribute, outToJson, textDiff, type XmlOut, xmlChildren, xmlElements } from "../values.ts";
import type { Json } from "../../json.ts";

/**
 * Maximum shared-type depth allowed in a block deleted by the server. The block itself counts as level 1.
 * Elements, text, maps and arrays may nest up to twice the server's 64-level room limit.
 * That depth uses about a sixth of a 1 MiB debug-build stack.
 * The limit is defined in `limits.ts`, which has no imports and cannot form an uninitialized cycle.
 */
export { MAX_YJS_DELETE_DEPTH };
/** Most nested arrays and maps in one value the crate deletes or overwrites (twice the server's 128). */
const MAX_ANY_NESTING = 2 * MAX_YJS_DELETE_DEPTH;

/** True when the crate may delete `y`: its shared types and the values in them stay within the limits. */
export function fits(y: XmlOut): boolean {
  return within(y);
}

/** True when an attribute value (or anything stored) stays within the limits, so it may be overwritten. */
export function valueFits(v: unknown): boolean {
  return within(v);
}

/**
 * For each child, reports whether the write and read leave it unpaired and too tall for yrs to delete.
 * The child stays, reduced unless a block operation deletes it by id. Block ops refuse that delete first.
 */
export function tall(kids: Kids, pair: readonly (number | undefined)[]): boolean[] {
  const n = Math.min(kids.kids.length, pair.length);
  const out: boolean[] = [];
  for (let i = 0; i < n; i++) {
    const k = kids.kids[i] as Kid;
    out.push(gone(k, pair[i]) && !fits(k.y));
  }
  return out;
}

/** Unpaired by the write and read (not kept as unread). */
function gone(k: Kid, p: number | undefined): boolean {
  return p === undefined && k.old.kind !== "Keep";
}

/** An inline atom the writer may delete: `y` has no children and all attributes fit. */
export function bare(y: XmlOut): boolean {
  if (y instanceof Y.XmlElement) return y.length === 0 && attrValues(y).every((v) => within(v));
  if (y instanceof Y.XmlText) return attrValues(y).every((v) => within(v));
  return false;
}

/**
 * Walks `root` with a heap stack and returns false if a shared type exceeds `MAX_YJS_DELETE_DEPTH`.
 * It also returns false when a value exceeds `MAX_ANY_NESTING` nested arrays or maps.
 */
function within(root: unknown): boolean {
  const stack: [number, number, unknown][] = [[1, 0, root]];
  for (;;) {
    const top = stack.pop();
    if (top === undefined) return true;
    const [level, nesting, v] = top;
    if (level > MAX_YJS_DELETE_DEPTH || nesting > MAX_ANY_NESTING) return false;
    if (isShared(v)) {
      for (const k of inner(v)) stack.push([step(k, level), 0, k]);
    } else {
      for (const k of anyKids(v)) stack.push([level, nesting + 1, k]);
    }
  }
}

/** A shared type (yrs `Out::Y*`, a sub-document or an unknown type ref), not a plain value (`Out::Any`). */
function isShared(v: unknown): v is Y.AbstractType<unknown> | Y.Doc {
  return v instanceof Y.AbstractType || v instanceof Y.Doc;
}

/**
 * Returns the nesting level of `k` inside a shared type at `level`.
 * Plain values add no shared-type level. Dropping them does not recurse, so nested contents count as value nesting.
 */
function step(k: unknown, level: number): number {
  return isShared(k) ? level + 1 : level;
}

/** The values one level down a plain value: an array's items, a map's values (nothing for scalars and buffers). */
function anyKids(a: unknown): unknown[] {
  if (Array.isArray(a)) return a;
  if (typeof a === "object" && a !== null && !ArrayBuffer.isView(a)) return Object.values(a);
  return [];
}

/** What a shared type holds one level down. */
function inner(v: Y.AbstractType<unknown> | Y.Doc): unknown[] {
  if (v instanceof Y.XmlElement) return [...xmlChildren(v), ...attrValues(v)];
  if (v instanceof Y.XmlText) return [...attrValues(v), ...embeds(v)];
  if (v instanceof Y.XmlFragment) return xmlChildren(v);
  if (v instanceof Y.Text) return embeds(v);
  if (v instanceof Y.Array) return v.toArray();
  if (v instanceof Y.XmlHook) return [];
  if (v instanceof Y.Map) return [...v.values()];
  return [];
}

function attrValues<T>(x: Y.AbstractType<T>): unknown[] {
  return attributes(x).map(([, v]) => v);
}

/** A text's embedded values and its formatting values (strings hold nothing). */
function embeds(t: Y.Text): unknown[] {
  const out: unknown[] = [];
  for (const d of textDiff(t)) {
    if (typeof d.insert !== "string") out.push(d.insert);
    if (d.attributes !== undefined) out.push(...d.attributes.values());
  }
  return out;
}

/** A stored attribute as JSON (`get_attribute(..).and_then(out_to_json)`): absent, shared or too deep is none. */
export function storedAttr(el: Y.XmlElement, key: string): Json | undefined {
  return outToJson(getAttribute(el, key));
}

/** The first block (in document order) whose read id is in `deleted` and that holds more than the limits allow. */
export function tooDeepToDelete(frag: Y.XmlFragment, deleted: ReadonlySet<string>): string | undefined {
  if (deleted.size === 0) return undefined;
  const owners = Owners.scan(frag);
  const reader = new Reader(owners, Budget.spent());
  const stack: [Y.XmlElement, number][] = elements(frag)
    .toReversed()
    .map((e): [Y.XmlElement, number] => [e, 2]);
  for (;;) {
    const top = stack.pop();
    if (top === undefined) return undefined;
    const [el, depth] = top;
    if (depth >= MAX_DEPTH || schema().node(el.nodeName) === undefined) continue;
    const read = readId(reader, el);
    const id = read !== undefined && deleted.has(read) ? read : undefined;
    if (id === undefined) {
      const kids = elements(el);
      for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i] as Y.XmlElement, depth + 1]);
    } else if (!fits(el)) {
      return id;
    }
  }
}

function readId(reader: Reader, el: Y.XmlElement): string | undefined {
  if (!schema().hasBlockId(el.nodeName)) return undefined;
  return reader.blockId(el, storedAttr(el, "blockId"));
}

/** The element children of `parent` (yrs iteration: up to the first child that is not XML). */
export function elements(parent: Y.XmlFragment): Y.XmlElement[] {
  return xmlElements(parent);
}
