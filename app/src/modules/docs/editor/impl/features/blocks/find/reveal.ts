// Find never points at text nobody can see: the expands around a match open for this viewer only, through the same
// local state the caret uses (views/blocks expandState), never a shared attribute.
import type { Node as PMNode } from "@tiptap/pm/model";
import { expandState } from "../../../../views/blocks";

/** Opens every expand with a blockId that contains `pos`. */
export function openExpandsAt(doc: PMNode, pos: number): void {
  if (pos < 0 || pos > doc.content.size) return;
  const $p = doc.resolve(pos);
  for (let d = $p.depth; d > 0; d -= 1) {
    const n = $p.node(d);
    if (n.type.name === "expand" && typeof n.attrs.blockId === "string") expandState.set(n.attrs.blockId, true);
  }
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
