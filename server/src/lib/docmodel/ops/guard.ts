// Refuses ops that would rewrite content the read could not represent (`yjs::Damage`), so nothing the agent
// cannot see is dropped silently. Replacing a whole damaged block (that content stays) or deleting it is allowed.
import type { Node } from "../model.ts";
import type { PageRead } from "../yjs/mod.ts";
import { type BlockOp, OpError } from "./mod.ts";

/** Throws `OpError` (`block_not_editable`) when an op targets a block the read could not represent. */
export function check(read: PageRead, ops: readonly BlockOp[]): void {
  if (read.damage.isEmpty()) return;
  const lossy = new Map(read.damage.lossy);
  for (const [index, op] of ops.entries()) {
    const id = target(op);
    if (id === undefined) continue;
    const u = read.damage.unknownWithId(id);
    if (u !== undefined) {
      throw notEditable(index, id, `a \`${u.tag}\` block from a newer editor version`);
    }
    const resolved = read.aliases.get(id) ?? id;
    const reason = read.damage.unreadable.get(resolved) ?? read.damage.unreadable.get(id);
    if (reason !== undefined) throw notEditable(index, id, reason);
    let block: Node | undefined;
    for (const b of read.doc.root().content) {
      block = find(b, resolved);
      if (block !== undefined) break;
    }
    switch (op.op) {
      case "replace_text": {
        const why = block === undefined ? undefined : firstLossy(block, lossy);
        if (why !== undefined) throw notEditable(index, id, why);
        break;
      }
      case "delete":
        forget(block, lossy);
        break;
      case "append":
      case "insert_after":
      case "insert_before":
      case "replace":
      case "set_attrs":
        break;
    }
  }
}

function target(op: BlockOp): string | undefined {
  return op.op === "append" ? undefined : op.block_id;
}

function notEditable(index: number, id: string, reason: string): OpError {
  return new OpError({ code: "block_not_editable", index, blockId: id, reason });
}

function find(node: Node, id: string): Node | undefined {
  if (node.blockId() === id) return node;
  for (const c of node.content) {
    const hit = find(c, id);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** The reason recorded for `node` or any block inside it. */
function firstLossy(node: Node, lossy: ReadonlyMap<string, string>): string | undefined {
  const id = node.blockId();
  const own = id === undefined ? undefined : lossy.get(id);
  if (own !== undefined) return own;
  for (const c of node.content) {
    const hit = firstLossy(c, lossy);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function forget(node: Node | undefined, lossy: Map<string, string>): void {
  if (node === undefined) return;
  const id = node.blockId();
  if (id !== undefined) lossy.delete(id);
  for (const c of node.content) forget(c, lossy);
}
