// Preserve ids on unread elements and their descendants.
// New blocks cannot reuse those ids, keeping ids unique in the Yjs fragment.
import type * as Y from "yjs";
import { isBlockId, newBlockId } from "../ids.ts";
import * as json from "../json.ts";
import type { JsonObject } from "../json.ts";
import type { Node } from "../model.ts";
import { schema } from "../schema.ts";
import { MAX_DEPTH } from "../limits.ts";
import { unreadableReason } from "./damage.ts";
import { fitsAtLimit } from "./read.ts";
import { attributes, getAttribute, outToJson, xmlElements } from "./values.ts";

/** Every valid blockId stored on an unread element or inside one (iterative: any depth, no recursion). */
export function heldIds(frag: Y.XmlFragment): Set<string> {
  const out = new Set<string>();
  const stack: [Y.XmlElement, number, boolean][] = xmlElements(frag).map((e) => [e, 2, false]);
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [el, depth, inside] = top;
    const unread = inside || isUnread(el, depth);
    if (unread) {
      const id = storedId(el);
      if (id !== undefined) out.add(id);
    }
    for (const c of xmlElements(el)) stack.push([c, depth + 1, unread]);
  }
  return out;
}

function storedId(el: Y.XmlElement): string | undefined {
  const v = outToJson(getAttribute(el, "blockId"));
  return typeof v === "string" && isBlockId(v) ? v : undefined;
}

function isUnread(el: Y.XmlElement, depth: number): boolean {
  const found = schema().node(el.nodeName);
  if (found === undefined) return true;
  const spec = found[1];
  if (spec.inline) return false;
  if (depth >= MAX_DEPTH) return !fitsAtLimit(el);
  if (!spec.hasRequired()) return false;
  const attrs: JsonObject = {};
  for (const [k, v] of attributes(el)) {
    const j = outToJson(v);
    if (j !== undefined) json.set(attrs, k, j);
  }
  return unreadableReason(el.nodeName, attrs) !== undefined;
}

/** True when `node` or a descendant carries an id in `held`. */
export function holds(node: Node, held: ReadonlySet<string>): boolean {
  const stack: Node[] = [node];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    const id = n.blockId();
    if (id !== undefined && held.has(id)) return true;
    for (const c of n.content) stack.push(c);
  }
  return false;
}

/** `node` with every id in `held` replaced by a fresh one. */
export function withoutHeld(node: Node, held: ReadonlySet<string>): Node {
  const n = node.clone();
  reissue(n, held);
  return n;
}

function reissue(n: Node, held: ReadonlySet<string>): void {
  const stack: Node[] = [n];
  // Pre-order, as Rust's recursion: fresh ids are drawn in document order.
  for (let x = stack.pop(); x !== undefined; x = stack.pop()) {
    const id = x.blockId();
    if (id !== undefined && held.has(id)) {
      let fresh = newBlockId();
      while (held.has(fresh)) fresh = newBlockId();
      json.set(x.attrs, "blockId", fresh);
    }
    for (let i = x.content.length - 1; i >= 0; i--) stack.push(x.content[i] as Node);
  }
}
