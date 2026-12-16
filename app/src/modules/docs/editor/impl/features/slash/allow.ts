// When "/" may open the menu. Only a "/" the user just typed arms it (never paste, undo, or moving the caret back
// into old text), and never inside code, inline code, a word or a URL (the suggestion's prefix rule covers those).
import { Extension, type Range } from "@tiptap/core";
import type { Node as PMNode, ResolvedPos } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";

export interface SlashTrack {
  /** Position of the armed "/" (typed by the user), or null. */
  armed: number | null;
  /** Set by handleTextInput; the next doc change confirms it. */
  pending: number | null;
  /** The doc after the transaction being applied (the suggestion's `allow` only sees the editor's old state). */
  doc: PMNode | null;
}

export const newTrack = (): SlashTrack => ({ armed: null, pending: null, doc: null });

const MAX_QUERY = 32;

const slashAt = (doc: PMNode, pos: number) => pos >= 0 && pos < doc.content.size && doc.textBetween(pos, pos + 1) === "/";

function caretAfter(tr: Transaction, pos: number): boolean {
  const sel = tr.selection;
  if (sel.from <= pos || sel.to < sel.from) return false;
  return tr.doc.resolve(pos).sameParent(sel.$from);
}

/** Advance the tracker for one transaction (pure apart from the tracker object). */
export function trackTransaction(t: SlashTrack, tr: Transaction): void {
  t.doc = tr.doc;
  if (t.pending !== null && tr.docChanged) {
    const p = t.pending;
    t.pending = null;
    t.armed = slashAt(tr.doc, p) ? p : null;
    return;
  }
  if (t.armed === null) return;
  if (tr.docChanged) t.armed = tr.mapping.map(t.armed, 1);
  if (!slashAt(tr.doc, t.armed) || !caretAfter(tr, t.armed)) t.armed = null;
}

export function trackerExtension(t: SlashTrack) {
  return Extension.create({
    name: "osSlashTrack",
    // Before the slash suggestion (priority 1000): its `allow` reads what this plugin just recorded.
    priority: 1001,
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: new PluginKey("osSlashTrack"),
          props: {
            handleTextInput(_view, from, _to, text) {
              const i = text.lastIndexOf("/");
              t.pending = i >= 0 ? from + i : null;
              return false;
            },
          },
          state: {
            init: () => null,
            apply(tr) {
              trackTransaction(t, tr);
              return null;
            },
          },
        }),
      ];
    },
  });
}

const CODE_MARK = "code";

function inCode($pos: ResolvedPos): boolean {
  if ($pos.parent.type.spec.code) return true;
  const slash = $pos.parent.maybeChild($pos.index());
  return !!slash?.marks.some((m) => m.type.name === CODE_MARK);
}

/** An inline atom (mention, emoji, date...) right before "/" makes it part of a "word"; a line break does not. */
function afterAtom($pos: ResolvedPos): boolean {
  const before = $pos.nodeBefore;
  return !!before && !before.isText && before.type.name !== "hardBreak";
}

/** The context rules for a "/" at `range.from` in `doc`. */
export function contextAllows(doc: PMNode, range: Range): boolean {
  if (range.from < 0 || range.to > doc.content.size) return false;
  const $pos = doc.resolve(range.from);
  return $pos.parent.isTextblock && !inCode($pos) && !afterAtom($pos);
}

/** The query rules: "/ " is a literal slash; spaces are fine while something still matches. */
export function queryAllows(query: string, matches: (q: string) => boolean): boolean {
  if (/^\s/.test(query) || /\s\s/.test(query) || query.length > MAX_QUERY) return false;
  return !/\s/.test(query) || matches(query);
}

/** The `allow` hook for the slash suggestion. */
export function slashAllows(t: SlashTrack, range: Range, matches: (q: string) => boolean): boolean {
  const doc = t.doc;
  if (!doc || t.armed !== range.from || !contextAllows(doc, range)) return false;
  return queryAllows(doc.textBetween(range.from + 1, range.to), matches);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
