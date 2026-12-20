// Block rule 1: only deleting a block or ancestor may remove content the server cannot read.
// Refuse a batch that drops, retypes, reparents or reorders any block that holds unread content.
import type * as Y from "yjs";
import type { Doc, Node } from "../model.ts";
import { type PageRead, type UnreadBlock, UnreadInline, WriteSource, checkUnreadInline } from "../yjs/mod.ts";
import { type BlockOp, OpError, deletedIds } from "./mod.ts";

/** A parent: its nearest ancestor block id (`doc` for the page), then child indices through id-less nodes. */
interface Parent {
  id: string;
  path: number[];
  /** `id` and `path` as one comparable key. */
  key: string;
}

function parent(id: string, path: number[]): Parent {
  return { id, path, key: `${id}\u0000${path.join(",")}` };
}

/** Where a holder sits: type, parent, rank in document order, and the ids of the blocks above it. */
interface Place {
  type: string;
  parent: Parent;
  rank: number;
  above: string[];
}

/**
 * Refuses a batch unless its result keeps every read-page holder (id in `holders`) in place.
 * Each holder must retain its type and order among its parent's holders, unless a `delete` removes it.
 */
export function keeps(read: PageRead, next: Doc, holders: ReadonlySet<string>, ops: readonly BlockOp[]): void {
  const before = places(read.doc.root(), holders);
  const after = places(next.root(), holders);
  const deleted = deletedIds(ops, read.aliases);
  const order = [...before.entries()].toSorted((a, b) => a[1].rank - b[1].rank);
  const last = new Map<string, number>();
  for (const [id, was] of order) {
    if (deleted.has(id) || was.above.some((a) => deleted.has(a))) continue;
    const v = verdict(was, after.get(id), last.get(was.parent.key));
    if (typeof v === "number") {
      last.set(was.parent.key, v);
      continue;
    }
    const index = opIndex(ops, read.aliases, id, was.above);
    throw new OpError({ code: "unread_content", index, blockId: id, reason: v.reason });
  }
}

/**
 * Rule 2: A `replace` rewrites a textblock with unread inline content like a whole-page JSON write.
 * It uses the same placement. Refuse it if it drops lossy text or fails to specify which side keeps an element.
 */
export function inline(frag: Y.XmlFragment, [read, next]: [PageRead, Doc], ops: readonly BlockOp[]): void {
  if (!ops.some((op) => op.op === "replace")) return;
  let refused: UnreadInline;
  try {
    checkUnreadInline(frag, next, WriteSource.Json);
    return;
  } catch (e) {
    if (!(e instanceof UnreadInline)) throw e;
    refused = e;
  }
  const b = refused.blocks[0];
  if (b === undefined) return;
  const above = ancestors(read.doc.root(), b.blockId) ?? [];
  const index = opIndex(ops, read.aliases, b.blockId, above);
  throw new OpError({ code: "unread_content", index, blockId: b.blockId, reason: inlineReason(read, b) });
}

/** Names what the replacement does to the elements: the lossy texts it drops, the unknown elements it cannot side. */
function inlineReason(read: PageRead, b: UnreadBlock): string {
  const out: string[] = [];
  if (b.placeholders.length > 0) {
    const texts = b.placeholders.map((p) => `\`${p}\``);
    out.push(`the replacement drops ${texts.join(", ")}, the text of an element it cannot read`);
  }
  if (b.ambiguous) {
    const tags = read.damage.unknown.filter((u) => u.inBlock === b.blockId).map((u) => `\`${u.tag}\``);
    const what = tags.length === 0 ? "an element" : tags.join(", ");
    out.push(`the replacement changes text around ${what} it cannot read without saying which side it is on`);
  }
  return out.join("; ");
}

/** Ids of the blocks above block `id` in `node` (outermost first); `undefined` when `id` is not there. */
function ancestors(node: Node, id: string): string[] | undefined {
  if (node.blockId() === id) return [];
  let above: string[] | undefined;
  for (const c of node.content) {
    above = ancestors(c, id);
    if (above !== undefined) break;
  }
  if (above === undefined) return undefined;
  const own = node.blockId();
  if (own !== undefined) above.unshift(own);
  return above;
}

/** The holder's result rank if it stays put, after `last` (its parent's prior holder), or why not. */
function verdict(was: Place, now: Place | undefined, last: number | undefined): number | { reason: string } {
  if (now === undefined) return { reason: "the batch leaves it out" };
  if (now.type !== was.type) return { reason: `the batch makes it a \`${now.type}\`` };
  if (now.parent.key !== was.parent.key) return { reason: "the batch moves it to another parent" };
  if (last !== undefined && last > now.rank) {
    return { reason: "the batch moves it past another block holding such content" };
  }
  return now.rank;
}

/** The first `replace` of the holder or of a block above it (else the first `replace`). */
function opIndex(
  ops: readonly BlockOp[],
  aliases: ReadonlyMap<string, string>,
  id: string,
  above: readonly string[],
): number {
  const hits = (t: string): boolean => t === id || above.some((a) => a === t);
  const own = ops.findIndex((op) => {
    const r = replaced(op, aliases);
    return r !== undefined && hits(r);
  });
  if (own >= 0) return own;
  const any = ops.findIndex((op) => replaced(op, aliases) !== undefined);
  return any >= 0 ? any : 0;
}

function replaced(op: BlockOp, aliases: ReadonlyMap<string, string>): string | undefined {
  return op.op === "replace" ? (aliases.get(op.block_id) ?? op.block_id) : undefined;
}

function places(root: Node, holders: ReadonlySet<string>): Map<string, Place> {
  const walk = new Walk(holders);
  walk.children(root, parent("doc", []));
  return walk.out;
}

class Walk {
  rank = 0;
  above: string[] = [];
  out = new Map<string, Place>();

  constructor(readonly holders: ReadonlySet<string>) {}

  /** Notes every holder among the children of `node` (whose parent signature is `sig`) and below. */
  children(node: Node, sig: Parent): void {
    for (const [i, c] of node.content.entries()) {
      this.rank += 1;
      const id = c.blockId();
      if (id !== undefined && this.holders.has(id)) {
        this.out.set(id, { type: c.type, parent: sig, rank: this.rank, above: [...this.above] });
      }
      if (id === undefined) {
        this.children(c, parent(sig.id, [...sig.path, i]));
        continue;
      }
      this.above.push(id);
      this.children(c, parent(id, []));
      this.above.pop();
    }
  }
}
