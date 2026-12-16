// Stable blockIds: local edits get ids for new blocks and re-id copies (split, paste, duplicate); remote Yjs
// transactions are never touched, so two clients never fight over one block.
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { BLOCK_ID_TYPES, newBlockId } from "../../schema/spec";

export const blockIdKey = new PluginKey("osBlockId");

/** Positions of nodes that start inside the changed ranges of `trs` (mapped to the final doc). */
function changedStarts(trs: readonly Transaction[], doc: PMNode, take: (tr: Transaction) => boolean): { pos: number; node: PMNode }[] {
  const ranges: [number, number][] = [];
  trs.forEach((tr, i) => {
    if (!tr.docChanged || !take(tr)) return;
    tr.mapping.maps.forEach((map, j) => {
      map.forEach((_os, _oe, ns, ne) => {
        let from = ns;
        let to = ne;
        for (let k = j + 1; k < tr.mapping.maps.length; k += 1) {
          from = tr.mapping.maps[k]!.map(from, -1);
          to = tr.mapping.maps[k]!.map(to, 1);
        }
        for (let t = i + 1; t < trs.length; t += 1) {
          from = trs[t]!.mapping.map(from, -1);
          to = trs[t]!.mapping.map(to, 1);
        }
        ranges.push([from, to]);
      });
    });
  });
  const out: { pos: number; node: PMNode }[] = [];
  const seen = new Set<number>();
  for (const [from, to] of ranges) {
    const a = Math.max(0, Math.min(from, doc.content.size));
    const b = Math.max(a, Math.min(to, doc.content.size));
    doc.nodesBetween(a, b, (node, pos) => {
      if (pos >= a && pos < Math.max(b, a + 1) && BLOCK_ID_TYPES.has(node.type.name) && !seen.has(pos)) {
        seen.add(pos);
        out.push({ pos, node });
      }
      return !node.isTextblock;
    });
    const $a = doc.resolve(a);
    for (let d = $a.depth; d > 0; d -= 1) {
      const node = $a.node(d);
      const pos = $a.before(d);
      if (BLOCK_ID_TYPES.has(node.type.name) && node.attrs.blockId == null && !seen.has(pos)) {
        seen.add(pos);
        out.push({ pos, node });
      }
    }
  }
  return out;
}

/** Every blockId in the doc except at the given positions. */
function idsElsewhere(doc: PMNode, skip: Set<number>): Set<string> {
  const ids = new Set<string>();
  doc.descendants((node, pos) => {
    const id = node.attrs.blockId;
    if (typeof id === "string" && !skip.has(pos)) ids.add(id);
    return !node.isTextblock;
  });
  return ids;
}

/** A paste keeps only ids of this view's own last cut (still absent from the page: assignBlockIds checks); others
 * get new ids, since outside ids are never trusted. A drop keeps only ids it moved. */
function keepRule(trs: readonly Transaction[], before: PMNode, cut: ReadonlySet<string>): (id: string) => boolean {
  if (trs.some((tr) => tr.getMeta("paste") === true)) return (id) => cut.has(id);
  if (!trs.some((tr) => tr.getMeta("uiEvent") === "drop")) return () => true;
  const had = idsElsewhere(before, new Set());
  return (id) => had.has(id);
}

export function assignBlockIds(trs: readonly Transaction[], state: EditorState, take: (tr: Transaction) => boolean = () => true, keep: (id: string) => boolean = () => true): Transaction | null {
  const candidates = changedStarts(trs, state.doc, take);
  if (!candidates.length) return null;
  const withIds = candidates.filter((c) => typeof c.node.attrs.blockId === "string");
  const others = withIds.length ? idsElsewhere(state.doc, new Set(candidates.map((c) => c.pos))) : new Set<string>();
  const used = new Set<string>();
  let tr: Transaction | null = null;
  for (const { pos, node } of candidates) {
    const id = node.attrs.blockId as string | null;
    if (typeof id === "string" && keep(id) && !others.has(id) && !used.has(id)) {
      used.add(id);
      continue;
    }
    tr ??= state.tr;
    tr.setNodeAttribute(pos, "blockId", newBlockId());
  }
  if (tr) tr.setMeta("addToHistory", true).setMeta(blockIdKey, true);
  return tr;
}

const isRemote = (tr: Transaction) => !!tr.getMeta(ySyncPluginKey)?.isChangeOrigin;
const NONE: ReadonlySet<string> = new Set();

/** blockIds of the blocks a cut removed whole (in memory, this view only): a paste may move them back. */
function cutIds(tr: Transaction, old: EditorState, prev: ReadonlySet<string>): ReadonlySet<string> {
  if (tr.getMeta("uiEvent") !== "cut") return prev;
  const { from, to } = old.selection;
  const ids = new Set<string>();
  old.doc.nodesBetween(from, to, (n, pos) => void (pos >= from && pos + n.nodeSize <= to && typeof n.attrs.blockId === "string" && ids.add(n.attrs.blockId)));
  return ids;
}

export const BlockIds = Extension.create({
  name: "osBlockIds",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: blockIdKey,
        state: { init: () => NONE, apply: (tr, cut: ReadonlySet<string>, old) => cutIds(tr, old, cut) },
        appendTransaction: (trs, old, state) => {
          const local = (tr: Transaction) => tr.docChanged && !isRemote(tr) && !tr.getMeta(blockIdKey);
          const cut = (blockIdKey.getState(state) as ReadonlySet<string> | undefined) ?? NONE;
          return trs.some(local) ? assignBlockIds(trs, state, local, keepRule(trs.filter(local), old.doc, cut)) : null;
        },
      }),
    ];
  },
});
