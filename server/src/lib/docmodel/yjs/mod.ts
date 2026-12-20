// The Yjs mapping (y-prosemirror as implemented by `@tiptap/y-tiptap` 3.3.0) over the page's Yjs document.
// Block-id policy and concurrency: see the crate README.
//
// Functions take the page's `Y.XmlFragment` (`ydoc.getXmlFragment(FRAGMENT)`); Rust's `txn` disappears. Writers
// run inside `frag.doc.transact(...)`, which joins a transaction the caller already opened.
import * as Y from "yjs";
import * as json from "../json.ts";
import type { Doc } from "../model.ts";
import { Node } from "../model.ts";
import { ReadKind } from "../render/standin.ts";
import type { Standins } from "../render/standin.ts";
import { NewIds, repairCounted } from "../repair.ts";
import { schema } from "../schema.ts";
import { oversizedTables } from "../text.ts";
import { MAX_DEPTH } from "../limits.ts";
import { Budget, settle, size as budgetSize } from "./budget.ts";
import type { Damage } from "./damage.ts";
import { Owners, Reader } from "./read.ts";
import { getAttribute, hasAttribute, outToJson, xmlChildren } from "./values.ts";
import { valueFits } from "./write/deep.ts";

export { Damage, UnknownElement } from "./damage.ts";
export { heldIds } from "./held.ts";
export {
  WriteSource,
  checkUnreadInline,
  writeYChecked,
  writeYCheckedByReading,
  UnreadBlock,
  UnreadInline,
  type AttrReplaced,
  type Kept,
  KeptWhy,
  Written,
} from "./inline_guard.ts";
export { longestIncreasing } from "./lis.ts";
export { MAX_YJS_DELETE_DEPTH, tooDeepToDelete } from "./write/deep.ts";
export { writeY, writeYReplacing } from "./write.ts";

/** The page's `XmlFragment` name (Tiptap Collaboration's default `field`). */
export const FRAGMENT = "default";

/**
 * Reads the fragment as a valid document. Never fails: unknown nodes are dropped (like the editor), bad attrs
 * reset to their defaults, broken structure repaired.
 */
export function readY(frag: Y.XmlFragment): Doc {
  return readWithAliases(frag)[0];
}

/** `readY` plus the derived-id aliases (derived id → the id the block reads), for resolving block ops. */
export function readWithAliases(frag: Y.XmlFragment): [Doc, Map<string, string>] {
  const r = readFull(frag);
  return [r.doc, r.aliases];
}

/** One read of a page: the document, derived-id aliases, and what could not be read as stored. */
export class PageRead {
  constructor(
    public doc: Doc,
    public aliases: Map<string, string>,
    public damage: Damage,
  ) {}

  /** True when the page budget stopped the read (`damage.cut`): the page holds more than `doc` shows. */
  wasCut(): boolean {
    return this.damage.cut !== undefined;
  }

  /** `PageRead::clone`. */
  clone(): PageRead {
    return new PageRead(this.doc.clone(), new Map(this.aliases), this.damage.clone());
  }
}

/** Reads the fragment like `readY`, keeping the aliases and the damage report. */
export function readFull(frag: Y.XmlFragment): PageRead {
  const owners = Owners.scan(frag);
  return settle((start): [PageRead, number, number] => {
    const [doc, reader] = readPage(frag, owners, start, undefined);
    const size = budgetSize([doc.root()]);
    const used = reader.budget.used();
    return [new PageRead(doc, reader.aliases, reader.damage), size, used];
  });
}

/**
 * `readFull` for display (`render`): the repaired root with markers where its stand-ins were, and the damage.
 * Markers do not count against `MAX_NODES`, so the read stops where `readFull` does.
 */
export function readMarked(frag: Y.XmlFragment, standins: Standins): [Node, Damage] {
  const owners = Owners.scan(frag);
  return settle((start): [[Node, Damage], number, number] => {
    const [doc, reader] = readPage(frag, owners, start, standins);
    const [root, markers] = standins.swap(doc.intoNode(), ReadKind.from(reader.damage.cut !== undefined));
    const size = Math.max(0, budgetSize([root]) - markers);
    const used = reader.budget.used();
    return [[root, reader.damage], size, used];
  });
}

/** One read of the page from `start`: the repaired document and the reader holding aliases, damage and budget. */
function readPage(
  frag: Y.XmlFragment,
  owners: Owners,
  start: Budget,
  render: Standins | undefined,
): [Doc, Reader] {
  const walker = new Reader(owners, start).rendering(render);
  const content = walker.children(frag, 2);
  walker.finish();
  const [doc, fixes] = repairCounted(Node.element("doc", {}, content), NewIds.Deterministic);
  walker.damage.addFixes(fixes);
  walker.damage.oversizedTables = oversizedTables(doc.root());
  return [doc, walker];
}

/**
 * Stores the id each block reads onto every block whose stored `blockId` differs; returns how many. A concurrent
 * id from the editor plugin wins or loses last-writer-wins; the derived id stays resolvable as an alias.
 */
export function ensureBlockIds(frag: Y.XmlFragment): number {
  const todo: [Y.XmlElement, string][] = [];
  const owners = Owners.scan(frag);
  const reader = new Reader(owners, Budget.spent());
  collectMissing(reader, frag, todo, 2);
  if (todo.length > 0) {
    const doc = frag.doc;
    if (doc === null) throw new Error("ensureBlockIds: the fragment belongs to no Y.Doc");
    doc.transact(() => {
      for (const [el, id] of todo) el.setAttribute("blockId", id);
    });
  }
  return todo.length;
}

function collectMissing(
  reader: Reader,
  parent: Y.XmlFragment,
  todo: [Y.XmlElement, string][],
  depth: number,
): void {
  if (depth > MAX_DEPTH) return;
  for (const child of xmlChildren(parent)) {
    if (!(child instanceof Y.XmlElement)) continue;
    if (schema().hasBlockId(child.nodeName)) {
      const stored = hasAttribute(child, "blockId");
      const value = getAttribute(child, "blockId");
      const fits = !stored || valueFits(value);
      const current = stored ? outToJson(value) : undefined;
      const id = reader.blockId(child, current);
      if (fits && json.asStr(current) !== id) todo.push([child, id]);
    }
    collectMissing(reader, child, todo, depth + 1);
  }
}
