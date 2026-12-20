// Stale whole-page writes apply the agent's block changes (base → mine) onto the page as it stands.
// A save can preserve edits made elsewhere. See "Stale whole-page writes" in the README.
import { IdFiller } from "../ids.ts";
import type { JsonObject } from "../json.ts";
import { fit } from "../markdown/mod.ts";
import { Doc } from "../model.ts";
import { schema } from "../schema.ts";
import type { PageRead } from "../yjs/mod.ts";
import { Build } from "./build.ts";
import { Check, Conflicts } from "./check.ts";
import { freshIds } from "./fresh.ts";
import { Side } from "./side.ts";
import { Tree } from "./tree.ts";
import * as unread from "./unread.ts";

export type ConflictKind = "both_changed" | "changed_deleted" | "deleted_changed" | "anchor_gone";
export const ConflictKind = {
  /** Both sides changed the block (text, attrs, a retyped container, or both moved it). */
  BothChanged: "both_changed",
  /** The agent changed or moved a block current deleted. */
  ChangedDeleted: "changed_deleted",
  /** The agent deleted a block current changed (anywhere inside it). */
  DeletedChanged: "deleted_changed",
  /** The agent anchored a block beside neighbours or inside a parent absent from the current page. */
  AnchorGone: "anchor_gone",
} as const satisfies Record<string, ConflictKind>;

export class BlockConflict {
  constructor(
    public blockId: string,
    public kind: ConflictKind,
  ) {}

  toJSON(): JsonObject {
    return { block_id: this.blockId, kind: this.kind };
  }
}

/** Ids named in `toString` and `hint` before "and N more". */
const NAMED = 8;

/** Why a stale write cannot be applied; nothing is written. `toString()` is Rust's `Display`. */
export class RebaseConflict extends Error {
  constructor(public conflicts: BlockConflict[]) {
    super("");
    this.name = "RebaseConflict";
    this.message = this.toString();
  }

  blockIds(): string[] {
    return this.conflicts.map((c) => c.blockId);
  }

  hint(): string {
    return (
      `the page changed since you read it: re-read the page and redo your change to ${this.named()}, or change ` +
      "just those blocks with block ops (apply_doc_ops)"
    );
  }

  private named(): string {
    const ids = this.blockIds();
    const shown = ids.slice(0, NAMED).join(", ");
    const more = Math.max(0, ids.length - NAMED);
    return more === 0 ? shown : `${shown} and ${more} more`;
  }

  override toString(): string {
    return `the page changed since it was read: ${this.conflicts.length} conflicting block(s): ${this.named()}`;
  }

  toJSON(): JsonObject {
    return { conflicts: this.conflicts.map((c) => c.toJSON()) };
  }
}

/**
 * The current page with exactly the agent's block-level changes (`mine` against `base`), or every conflicting
 * block (throws `RebaseConflict`). `base == current` gives `mine` itself.
 */
export function rebaseOnto(base: Doc, mine: Doc, current: Doc): Doc {
  return rebase(base, mine, current, []);
}

/**
 * `rebaseOnto` with the reads' damage: an agent change to a block that holds unread content in current but did
 * not in the base is `BothChanged`. The server calls this one (base = `readFull` at `base_rev`). Throws
 * `RebaseConflict`.
 */
export function rebaseRead(base: PageRead, mine: Doc, current: PageRead): Doc {
  const fresh = unread.newHolders(base.damage, current.damage);
  return rebase(base.doc, mine, current.doc, fresh);
}

function rebase(base: Doc, mine: Doc, current: Doc, holders: readonly string[]): Doc {
  const b = new Tree(base.root());
  const ct = new Tree(current.root());
  const mineDoc = freshIds(b, mine, ct);
  const m = new Side(new Tree(mineDoc.root()), b);
  const c = new Side(ct, b);
  const out = Conflicts.default();
  new Check(b, m, c).run(out);
  unread.check(b, m, holders, out);
  const build = new Build(m, c, new Set(), out);
  const root = build.root();
  const seen = build.seen;
  build.seen = new Set();
  if (out.isEmpty()) missing(m, c, seen, out);
  if (!out.isEmpty()) throw new RebaseConflict(out.list);
  IdFiller.default().fill(schema(), root);
  return fit(new Doc(root));
}

/**
 * Nodes both sides keep that no parent chain reached (the agent moved a block into one current moved into it):
 * named by the agent's moves among them, else all.
 */
function missing(m: Side, c: Side, seen: ReadonlySet<string>, out: Conflicts): void {
  const lost: string[] = [];
  for (let i = 1; i < c.t.nodes.length; i++) {
    if (c.baseOf(i) === undefined || m.t.id(c.t.idOf(i)) !== undefined) {
      const id = c.t.idOf(i);
      if (!seen.has(id)) lost.push(id);
    }
  }
  for (let i = 1; i < m.t.nodes.length; i++) {
    if (m.baseOf(i) !== undefined) continue;
    const id = m.t.idOf(i);
    if (!seen.has(id)) lost.push(id);
  }
  const placed = (id: string): boolean => {
    const i = m.t.id(id);
    return i !== undefined && !m.stays(i);
  };
  const named = lost.filter(placed);
  for (const id of named.length === 0 ? lost : named) out.add(id, ConflictKind.BothChanged);
}
