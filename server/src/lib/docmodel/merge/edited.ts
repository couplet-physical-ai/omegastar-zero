// What an edited node preserves from its stored counterpart ("Edited" in rules.md): the stored type and attrs
// remain as read back. Textblocks also preserve inline content outside the agent's change.
import * as json from "../json.ts";
import type { JsonObject } from "../json.ts";
import type { Node } from "../model.ts";
import { schema } from "../schema.ts";
import * as inline from "./inline.ts";

type Attrs = JsonObject;

/** Settles `out` (built from the agent's `new`) against the `stored` node it continues and its read-back `canon`. */
export function settle(out: Node, next: Node, stored: Node, canon: Node | undefined): void {
  const text = textlike(next.type);
  if (canon === undefined || canon.type !== next.type || textlike(stored.type) !== text) return;
  out.type = stored.type;
  out.attrs = attrs(stored.attrs, canon.attrs, next.attrs);
  if (text) out.content = inline.merge(stored.content, canon.content, next.content);
}

/** The stored attrs, except where the agent's read differs from the read-back: there the agent's value (or none). */
export function attrs(stored: Attrs, canon: Attrs, next: Attrs): Attrs {
  const out = json.clone(stored);
  for (const k of [...json.keys(canon), ...json.keys(next)]) {
    if (json.eq(json.get(canon, k), json.get(next, k))) continue;
    const v = json.get(next, k);
    if (v === undefined) json.remove(out, k);
    else json.set(out, k, json.clone(v));
  }
  return out;
}

/** A node whose children are inline content (or code text). */
export function textlike(kind: string): boolean {
  const s = schema();
  const n = s.node(kind);
  return n !== undefined && (n[1].inlineContent(s) || n[1].code);
}
