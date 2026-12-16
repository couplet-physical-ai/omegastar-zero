// Y.XmlFragment → ProseMirror JSON without ProseMirror, for static paint from a local Y.Doc. Types only from yjs:
// the host's provider chunk owns Yjs, so the editor entry never imports it (one copy, and no instanceof across two).
import type * as Y from "yjs";
import { MARK_NAMES, type DocJSON, type MarkJSON, type MarkName, type NodeJSON } from "./types";

/** A mark's place in schema order, -1 for none (a lookup, not a module-level table: readers of TOO_DEEP ship none). */
const rank = (type: string): number => MARK_NAMES.indexOf(type as MarkName);
/** Yjs nesting a client reads (the server refuses past 64; Docs pages need at most 49): deeper never recurses. */
export const MAX_Y_DEPTH = 128;
/** The node standing in for content nested past MAX_Y_DEPTH: DocStatic shows it as too deep, the schema lock trips. */
export const TOO_DEEP = "nestedTooDeep";

function marksOf(attrs: Record<string, unknown> | undefined): MarkJSON[] | undefined {
  if (!attrs) return undefined;
  const marks: MarkJSON[] = [];
  for (const [key, value] of Object.entries(attrs)) {
    const type = key.split("--")[0];
    if (type === "ychange" || rank(type!) < 0) continue;
    const a = value && typeof value === "object" && Object.keys(value).length ? value : undefined;
    marks.push((a ? { type, attrs: a } : { type }) as MarkJSON);
  }
  marks.sort((x, y) => rank(x.type) - rank(y.type));
  return marks.length ? marks : undefined;
}

function textNodes(t: Y.XmlText, out: NodeJSON[]): void {
  for (const d of t.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
    if (typeof d.insert !== "string" || !d.insert) continue;
    const marks = marksOf(d.attributes);
    out.push(marks ? { type: "text", text: d.insert, marks } : { type: "text", text: d.insert });
  }
}

const isText = (c: unknown): c is Y.XmlText => typeof (c as Y.XmlText).toDelta === "function";
const isElement = (c: unknown): c is Y.XmlElement => typeof (c as Y.XmlElement).nodeName === "string" && typeof (c as Y.XmlElement).getAttributes === "function";

function children(el: Y.XmlFragment | Y.XmlElement, depth: number): NodeJSON[] {
  const out: NodeJSON[] = [];
  for (const c of el.toArray()) {
    if (isText(c)) textNodes(c, out);
    else if (isElement(c)) out.push(element(c, depth + 1));
  }
  return out;
}

function element(el: Y.XmlElement, depth: number): NodeJSON {
  if (depth > MAX_Y_DEPTH) return { type: TOO_DEEP } as unknown as NodeJSON;
  const attrs = { ...el.getAttributes() } as Record<string, unknown>;
  delete attrs.ychange;
  // A person id has one stored form and an address is never served (API.md §8); older Yjs may hold either.
  if (el.nodeName === "mention" && typeof attrs.id === "string") attrs.id = attrs.id.toLowerCase();
  if (el.nodeName === "mention") delete attrs.email;
  const content = children(el, depth);
  const node: Record<string, unknown> = { type: el.nodeName };
  if (Object.keys(attrs).length) node.attrs = attrs;
  if (content.length) node.content = content;
  return node as unknown as NodeJSON;
}

/** One block (a fragment child) as node JSON: a reader rebuilds only the blocks whose Yjs items changed and keeps
 * the other objects, so DocStatic re-renders just those. */
export const yElementToJSON = (el: Y.XmlElement): NodeJSON => element(el, 1);

/** The fragment as `{type:"doc"}` JSON. Attrs that Yjs does not store (null) are simply absent. */
export function yFragmentToJSON(frag: Y.XmlFragment): DocJSON {
  return { type: "doc", content: children(frag, 0) };
}

/** True when the fragment has no blocks yet (a new page, or a doc that has not synced). */
export const yFragmentEmpty = (frag: Y.XmlFragment): boolean => frag.length === 0;
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
