// "Turn into": converts the blocks in the selection, keeping blockIds (and indent/alignment where both types
// have them). Headings and code blocks leave lists first; lists convert in place; wrappers wrap or swap kind.
import type { CommandProps } from "@tiptap/core";
import type { Node as PMNode, NodeType, ResolvedPos } from "@tiptap/pm/model";
import { findWrapping } from "@tiptap/pm/transform";
import { TextSelection, type Transaction } from "@tiptap/pm/state";

type Attrs = Record<string, unknown>;

export const LIST_ITEM: Record<string, string> = { bulletList: "listItem", orderedList: "listItem", taskList: "taskItem" };
export const WRAPPERS = new Set(["blockquote", "panel", "expand"]);
const TEXTBLOCKS = new Set(["paragraph", "heading", "codeBlock"]);
const ITEMS = new Set(["listItem", "taskItem"]);
const KEEP = ["blockId", "textAlign", "indent"];

/** Kinds the block menu and slash menu may ask for. */
export const canTurnInto = (type: string): boolean => TEXTBLOCKS.has(type) || type in LIST_ITEM || WRAPPERS.has(type);

function ancestor($p: ResolvedPos, test: (n: PMNode) => boolean): { node: PMNode; pos: number; depth: number } | null {
  for (let d = $p.depth; d > 0; d -= 1) if (test($p.node(d))) return { node: $p.node(d), pos: $p.before(d), depth: d };
  return null;
}

/** Attrs for `type` that keep what the old node had in common with it. */
export function keptAttrs(old: PMNode, type: NodeType, attrs: Attrs): Attrs {
  const out: Attrs = {};
  const has = type.spec.attrs ?? {};
  for (const k of KEEP) if (k in has && k in old.attrs) out[k] = old.attrs[k];
  return { ...out, ...attrs };
}

function liftOutOfLists(p: CommandProps): boolean {
  let lifted = false;
  for (let i = 0; i < 16; i += 1) {
    const item = ancestor(p.tr.selection.$from, (n) => ITEMS.has(n.type.name));
    if (!item || !p.commands.liftListItem(item.node.type.name)) return lifted;
    lifted = true;
  }
  return lifted;
}

function textblocksInSelection(p: CommandProps): { node: PMNode; pos: number }[] {
  const out: { node: PMNode; pos: number }[] = [];
  const { from, to } = p.tr.selection;
  p.tr.doc.nodesBetween(from, Math.max(to, from + 1), (node, pos) => {
    if (node.isTextblock) out.push({ node, pos });
    return !node.isTextblock;
  });
  return out;
}

function setTextblocks(p: CommandProps, type: NodeType, attrs: Attrs): boolean {
  const { from, to } = p.tr.selection;
  const before = p.tr.steps.length;
  p.tr.setBlockType(from, to, type, (old) => keptAttrs(old, type, attrs));
  return p.tr.steps.length > before || textblocksInSelection(p).every((b) => b.node.type === type);
}

/** Several selected textblocks become one code block (lines joined), keeping the first blockId. */
function mergeIntoCode(p: CommandProps, type: NodeType, attrs: Attrs): boolean {
  const blocks = textblocksInSelection(p);
  const first = blocks[0];
  const last = blocks[blocks.length - 1];
  const sameParent = blocks.every((b) => p.tr.doc.resolve(b.pos).parent === p.tr.doc.resolve(first!.pos).parent);
  if (blocks.length < 2 || !sameParent) return setTextblocks(p, type, attrs);
  const text = blocks.map((b) => b.node.textBetween(0, b.node.content.size, "\n", (leaf) => (leaf.type.name === "hardBreak" ? "\n" : leaf.textContent))).join("\n");
  const code = type.create(keptAttrs(first!.node, type, attrs), text ? p.tr.doc.type.schema.text(text) : null);
  p.tr.replaceWith(first!.pos, last!.pos + last!.node.nodeSize, code);
  p.tr.setSelection(TextSelection.create(p.tr.doc, first!.pos + 1 + code.content.size));
  return true;
}

/** Lifts the blocks of the wrapper at `pos` (quote, panel, expand) into its place. */
export function unwrapAt(tr: Transaction, pos: number): boolean {
  const node = tr.doc.nodeAt(pos);
  if (!node || !WRAPPERS.has(node.type.name)) return false;
  const $s = tr.doc.resolve(pos + 1);
  const range = $s.blockRange(tr.doc.resolve(pos + node.nodeSize - 1));
  if (!range) return false;
  // Panels and expands are isolating, so liftTarget refuses them: lift to the wrapper's own parent.
  tr.lift(range, $s.depth - 1);
  return true;
}

function toParagraph(p: CommandProps, type: NodeType): boolean {
  if (textblocksInSelection(p).some((b) => b.node.type !== type)) return setTextblocks(p, type, {});
  if (liftOutOfLists(p)) return true;
  const wrap = ancestor(p.tr.selection.$from, (n) => WRAPPERS.has(n.type.name));
  return wrap ? unwrapAt(p.tr, wrap.pos) : true;
}

function toTextblock(p: CommandProps, type: NodeType, attrs: Attrs): boolean {
  if (type.name === "paragraph") return toParagraph(p, type);
  liftOutOfLists(p);
  return type.name === "codeBlock" ? mergeIntoCode(p, type, attrs) : setTextblocks(p, type, attrs);
}

/** The whole list changes kind; items keep their content and blockIds (positions do not move). */
function convertList(p: CommandProps, list: { node: PMNode; pos: number }, type: string, attrs: Attrs): boolean {
  const { schema } = p.state;
  const listType = schema.nodes[type];
  const itemType = schema.nodes[LIST_ITEM[type]!];
  const keep = keptAttrs(list.node, listType!, attrs);
  if (list.node.firstChild?.type === itemType) {
    p.tr.setNodeMarkup(list.pos, listType, keep);
    return true;
  }
  const items: PMNode[] = [];
  list.node.forEach((it) => items.push(itemType!.create({ blockId: it.attrs.blockId }, it.content)));
  const { anchor, head } = p.tr.selection;
  p.tr.replaceWith(list.pos, list.pos + list.node.nodeSize, listType!.create(keep, items));
  p.tr.setSelection(TextSelection.create(p.tr.doc, anchor, head));
  return true;
}

function toList(p: CommandProps, type: string, attrs: Attrs): boolean {
  const list = ancestor(p.tr.selection.$from, (n) => n.type.spec.group?.split(" ").includes("list") ?? false);
  if (list?.node.type.name === type) return true;
  if (list && list.node.type.name in LIST_ITEM) return convertList(p, list, type, attrs);
  return p.commands.toggleList(type, LIST_ITEM[type]!, false, attrs);
}

function toWrapper(p: CommandProps, type: NodeType, attrs: Attrs): boolean {
  const { $from, $to } = p.tr.selection;
  const wrap = ancestor($from, (n) => WRAPPERS.has(n.type.name));
  if (wrap?.node.type === type) return true;
  if (wrap) {
    p.tr.setNodeMarkup(wrap.pos, type, keptAttrs(wrap.node, type, attrs));
    return true;
  }
  const range = $from.blockRange($to, (n) => n.type.name === "doc" || n.type.name === "column");
  const wrapping = range && findWrapping(range, type, { ...attrs });
  if (!range || !wrapping) return false;
  p.tr.wrap(range, wrapping);
  return true;
}

/** The body of the `osTurnInto` command. */
export function turnInto(p: CommandProps, typeName: string, attrs: Attrs = {}): boolean {
  const type = p.state.schema.nodes[typeName];
  if (!type || !canTurnInto(typeName)) return false;
  if (!p.dispatch) return true;
  if (typeName in LIST_ITEM) return toList(p, typeName, attrs);
  if (WRAPPERS.has(typeName)) return toWrapper(p, type, attrs);
  return toTextblock(p, type, attrs);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
