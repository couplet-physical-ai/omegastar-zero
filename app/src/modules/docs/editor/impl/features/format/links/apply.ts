// What the link form does to the document: open on the right range, apply a URL or a page, remove a link.
import type { Editor } from "@tiptap/core";
import type { Mark } from "@tiptap/pm/model";
import { TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { PageHit } from "../../../../types";
import type { FormState } from "./LinkMenu";
import { caretOnLink, linkAt, type LinkRange } from "./ranges";
import { insertSmartLink, pageLinkNode } from "./smart";
import type { TitleSource } from "./titles";
import { isBareLinkText, linkLabel, normalizeHref, pageUrl } from "./url";

/** The link the selection sits in (caret on a link, or a selection inside one link). */
export function selectionLink(state: EditorState): LinkRange | null {
  const { from, to, empty } = state.selection;
  if (empty) return caretOnLink(state) ? linkAt(state, from) : null;
  const range = linkAt(state, from + 1);
  return range && range.from <= from && range.to >= to ? range : null;
}

/** The form for `range` (an existing link), or for the selection / caret. */
/** Selected text that is itself an address prefills the Link field. */
function hrefInText(text: string): string {
  const typed = normalizeHref(text);
  return typed && /^\S+\.\S+$|^[a-z]+:/i.test(text.trim()) ? typed : "";
}

export function formFor(state: EditorState, range: LinkRange | null): FormState {
  const existing = range ?? selectionLink(state);
  const { from, to } = existing ?? state.selection;
  const text = state.doc.textBetween(from, to, " ");
  if (!existing) return { from, to, href: hrefInText(text), text, existing: false, bare: false };
  return { from, to, href: existing.href, text, existing: true, bare: isBareLinkText(text, existing.href) };
}

/** Text written for the reader rather than by the author: empty, the URL, its label or its title. */
function isAutomatic(text: string, href: string, titles: TitleSource): boolean {
  const t = text.trim();
  return t === "" || t === href || isBareLinkText(t, href) || t === linkLabel(href) || t === titles.cached(href);
}

function keptMarks(tr: Transaction, from: number, to: number): readonly Mark[] {
  return from < to ? (tr.doc.nodeAt(from)?.marks ?? []) : tr.doc.resolve(from).marks();
}

function writeLink(tr: Transaction, cur: FormState, text: string, href: string): number {
  const type = tr.doc.type.schema.marks.link;
  let end = cur.to;
  if (text !== cur.text || cur.from === cur.to) {
    tr.insertText(text, cur.from, cur.to);
    end = cur.from + text.length;
  }
  tr.removeMark(cur.from, end, type);
  tr.addMark(cur.from, end, type!.create({ href }));
  tr.setMeta("preventAutolink", true);
  return end;
}

function finish(tr: Transaction, end: number): boolean {
  tr.setSelection(TextSelection.create(tr.doc, end));
  tr.removeStoredMark(tr.doc.type.schema.marks.link!);
  return true;
}

export function applyLink(editor: Editor, cur: FormState, text: string, href: string, titles: TitleSource): void {
  const untouched = text === cur.text && cur.existing && href !== cur.href && isAutomatic(cur.text, cur.href, titles);
  const smart = text.trim() === "" || isBareLinkText(text, href) || untouched;
  if (cur.bare && smart && href === cur.href) {
    editor.chain().focus().setTextSelection(Math.min(cur.to, editor.state.doc.content.size)).run();
    return;
  }
  editor
    .chain()
    .focus()
    .command(({ tr }) => finish(tr, smart ? insertSmartLink(tr, cur.from, cur.to, href, keptMarks(tr, cur.from, cur.to)) : writeLink(tr, cur, text, href)))
    .run();
}

/** A page from the form's search: a chip (titled per reader) without text, otherwise the text links to it. */
export function applyPage(editor: Editor, cur: FormState, page: PageHit, text: string): void {
  editor
    .chain()
    .focus()
    .command(({ tr }) => {
      if (text.trim()) return finish(tr, writeLink(tr, cur, text, pageUrl(page.id)));
      const chip = pageLinkNode(tr.doc.type.schema, { pageId: page.id, targetBlockId: null, anchor: null });
      if (!chip) return false;
      tr.replaceWith(cur.from, cur.to, chip);
      return finish(tr, cur.from + chip.nodeSize);
    })
    .run();
}

/** Unlink, keeping the text the reader saw. */
export function removeLink(editor: Editor, range: LinkRange): void {
  editor
    .chain()
    .focus()
    .command(({ tr }) => {
      tr.removeMark(range.from, range.to, tr.doc.type.schema.marks.link).setMeta("preventAutolink", true);
      return finish(tr, Math.min(range.to, tr.doc.content.size));
    })
    .run();
}
