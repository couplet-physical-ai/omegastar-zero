// Building and placing media blocks: embeds, link cards, conversions back to a link, the paste choice.
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { parseEmbed } from "../../../embeds";
import { cardUrlOk, MAX_URL } from "../../../embedInfo";
import { act, getMedia, onlyLink } from "./state";
import { boundary } from "./place";

export { cardUrlOk, MAX_URL };

export function embedNode(schema: Schema, url: string, provider?: string): PMNode | null {
  const t = url.length <= MAX_URL ? parseEmbed(url) : null;
  if (!t || (provider && t.provider !== provider)) return null;
  return schema.nodes.embed!.create({ provider: t.provider, url: t.href });
}

export const cardNode = (schema: Schema, url: string): PMNode | null => (cardUrlOk(url) ? schema.nodes.linkCard!.create({ url }) : null);

/** Inserts `node` at the boundary nearest `pos`; the caret stays where it was. */
export function insertBlockTr(tr: Transaction, pos: number, node: PMNode): Transaction {
  return tr.insert(boundary(tr.doc, pos, node.type, true), node).scrollIntoView();
}

/** Replaces the block at `pos` with `node`; the caret goes to the textblock after it (made when missing). */
export function replaceBlockTr(tr: Transaction, pos: number, node: PMNode): Transaction {
  const old = tr.doc.nodeAt(pos);
  if (!old) return tr;
  tr.replaceWith(pos, pos + old.nodeSize, node);
  const after = pos + node.nodeSize;
  const next = tr.doc.resolve(after).nodeAfter;
  if (!next?.isTextblock && node.isBlock && !node.isTextblock) tr.insert(after, tr.doc.type.schema.nodes.paragraph!.create());
  const inside = tr.doc.resolve(after).nodeAfter?.isTextblock ? after + 1 : after;
  return tr.setSelection(TextSelection.near(tr.doc.resolve(inside))).scrollIntoView();
}

export type PasteChoice = "embed" | "linkCard" | "link";

export const pasteChoices = (embeddable: boolean): PasteChoice[] => (embeddable ? ["embed", "linkCard", "link"] : ["linkCard", "link"]);

/** Applies the paste menu's choice: the link's line becomes an embed or a card; "link" keeps it as typed. */
export function pickPaste(view: EditorView, choice: PasteChoice): void {
  const m = getMedia(view.state).menu;
  if (!m) return;
  const { schema, doc } = view.state;
  const node = choice === "embed" ? embedNode(schema, m.url) : choice === "linkCard" ? cardNode(schema, m.url) : null;
  if (!node || !onlyLink(doc.nodeAt(m.anchor.pos), m.url)) return act(view, { type: "menu", menu: null });
  view.dispatch(replaceBlockTr(view.state.tr, m.anchor.pos, node));
  view.focus();
}
