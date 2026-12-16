// The three suggestion menus of the inline feature, on the shared ../../suggest bridge:
// `@` people (services.searchPeople), `[[` pages (services.searchPages), `:` emoji (lazy emojibase data).
import type { Editor, Range } from "@tiptap/core";
import { TextSelection, type EditorState } from "@tiptap/pm/state";
import { FileText } from "lucide-react";
import { suggestExtension, type SuggestItem } from "../../suggest";
import type { FeatureCtx } from "../types";
import type { PageHit, PersonHit } from "../../../types";
import { prime } from "../../../views/cache";
import { mentionAttrs } from "./commands";
import { Avatar } from "./Avatar";
import { searchSource, mapMaybe, type SearchSource } from "./source";
import { hasStrings, pushRecent, readRecent } from "./recent";
import { emojiData, findEmoji, hasEmoji, loadEmoji, rememberEmoji, type Emoji } from "./emoji";

const WAIT_MS = 140;
const clamp = (state: EditorState, n: number) => Math.max(0, Math.min(n, state.doc.content.size));

/** `allow` sees the editor's state before the keystroke (../../suggest passes no new state): read it clamped. */
function query(state: EditorState, range: Range, trigger: number): string {
  const from = clamp(state, range.from + trigger);
  return state.doc.textBetween(from, Math.max(from, clamp(state, range.to)), " ");
}

function inCode(state: EditorState, range: Range): boolean {
  const from = clamp(state, range.from);
  const to = Math.max(from, clamp(state, range.to));
  const code = state.schema.marks.code;
  return !!state.doc.resolve(from).parent.type.spec.code || (!!code && state.doc.rangeHasMark(from, to, code));
}

/** Replaces the trigger + query with an atom (and a space after it when the next character is not one). */
export function insertAt(editor: Editor, range: Range, name: string, attrs: Record<string, unknown>, space: boolean): void {
  editor
    .chain()
    .focus()
    .command(({ tr }) => {
      const node = tr.doc.type.schema.nodes[name]!.create(attrs);
      const next = tr.doc.resolve(range.to).nodeAfter;
      const pad = space && !(next?.isText && /^\s/.test(next.text ?? ""));
      tr.replaceWith(range.from, range.to, pad ? [node, tr.doc.type.schema.text(" ")] : node);
      tr.setSelection(TextSelection.create(tr.doc, range.from + node.nodeSize + (pad ? 1 : 0)));
      return true;
    })
    .run();
}

function emptyText(source: SearchSource<unknown>, q: string, what: string, hint: string): string {
  const t = q.trim();
  if (!t) return hint;
  const s = source.status(t);
  return s === "done" ? `No ${what} match “${t}”` : s === "error" ? `Couldn't search ${what}. Keep typing to retry.` : "Searching…";
}

/* People (@) */

const isPerson = (x: unknown): x is PersonHit => hasStrings(x, "id", "email", "name");
const recentPeople = () => readRecent("people", isPerson);

export function personItem(p: PersonHit, group?: string, remember?: (p: PersonHit) => void): SuggestItem {
  const name = p.name || p.email;
  return {
    key: `p:${p.email}`,
    label: name,
    text: `${name}, ${p.email}`,
    detail: p.email,
    icon: <Avatar name={name} src={p.avatar} />,
    group,
    run: (editor, range) => {
      if (remember) remember(p);
      else pushRecent("people", p, (x) => x.id || x.email, isPerson);
      const a = mentionAttrs(p.id, name);
      prime(`person:${a.id ?? p.email.toLowerCase()}`, async () => p);
      insertAt(editor, range, "mention", a, true);
    },
  };
}

/** Names have spaces, prose has more: give up after 4 words, a double space, or words that matched nobody. */
function mentionAllowed(state: EditorState, range: Range, people: SearchSource<PersonHit>): boolean {
  const q = query(state, range, 1);
  if (/^\s/.test(q) || /\s\s/.test(q) || q.length > 64 || q.split(" ").length > 4 || inCode(state, range)) return false;
  const cut = q.trimEnd().lastIndexOf(" ");
  return cut < 0 || !people.none(q.slice(0, cut));
}

export function mentionSuggest(ctx: FeatureCtx) {
  const people = searchSource<PersonHit>((q) => ctx.services.searchPeople?.(q), WAIT_MS);
  return suggestExtension({
    name: "mention",
    label: "Mention a person",
    char: "@",
    allowSpaces: true,
    items: (q) => {
      const remember = ctx.services.rememberPerson?.bind(ctx.services);
      if (q.trim()) return mapMaybe(people.get(q.trim()), (hits) => hits.slice(0, 8).map((p) => personItem(p, undefined, remember)));
      return (ctx.services.recentPeople?.() ?? recentPeople()).map((p) => personItem(p, "Recent", remember));
    },
    empty: (q) => emptyText(people, q, "people", "Type a name to mention someone"),
    allow: (ed, range) => mentionAllowed(ed.state, range, people),
    destroy: () => people.stop(),
  });
}

/* Pages ([[) */

const isPage = (x: unknown): x is PageHit => hasStrings(x, "id", "title", "space");
const recentPages = () => readRecent("pages", isPage);

function pageItem(p: PageHit, group?: string): SuggestItem {
  const title = p.title || "Untitled";
  return {
    key: `pg:${p.id}`,
    label: title,
    text: `${title}, ${p.space}`,
    detail: p.space,
    icon: p.icon ? <span className="os-in-pageicon">{p.icon}</span> : <FileText size={16} />,
    group,
    run: (editor, range) => {
      pushRecent("pages", p, (x) => x.id, isPage);
      prime(`page:${p.id}`, async () => ({ title: p.title, space: p.space, icon: p.icon ?? null }));
      insertAt(editor, range, "pageLink", { pageId: p.id, targetBlockId: null }, true);
    },
  };
}

export function pageSuggest(ctx: FeatureCtx) {
  const pages = searchSource<PageHit>((q) => ctx.services.searchPages?.(q), WAIT_MS);
  return suggestExtension({
    name: "pageLink",
    label: "Link a page",
    char: "[[",
    allowSpaces: true,
    items: (q) => (q.trim() ? mapMaybe(pages.get(q.trim()), (hits) => hits.slice(0, 10).map((p) => pageItem(p))) : recentPages().map((p) => pageItem(p, "Recent"))),
    empty: (q) => emptyText(pages, q, "pages", "Type to search pages"),
    destroy: () => pages.stop(),
    allow: (ed, range) => {
      const q = query(ed.state, range, 2);
      return !/^\s|[\]\n]/.test(q) && q.length <= 80 && !inCode(ed.state, range);
    },
  });
}

/* Emoji (:) */

function emojiItem(e: Emoji): SuggestItem {
  return {
    key: `e:${e.char}`,
    label: `:${e.name}:`,
    text: e.label,
    icon: <span className="os-in-emo">{e.char}</span>,
    run: (editor, range) => {
      rememberEmoji(e);
      insertAt(editor, range, "emoji", { char: e.char, name: e.name }, false);
    },
  };
}

const EMOJI_LIMIT = 8;
const emojiItems = (q: string) => {
  const hits = findEmoji(q, EMOJI_LIMIT);
  return hits ? hits.map(emojiItem) : loadEmoji().then(() => (findEmoji(q, EMOJI_LIMIT) ?? []).map(emojiItem));
};

/** `:word` with 2+ shortcode characters (the pre-keystroke query has one fewer), only while something matches. */
function emojiAllowed(state: EditorState, range: Range): boolean {
  const q = query(state, range, 1);
  if (!/^[a-z0-9_+-]{1,40}$/i.test(q) || inCode(state, range)) return false;
  return hasEmoji(q) !== false;
}

export function emojiSuggest() {
  return suggestExtension({
    name: "emoji",
    label: "Emoji",
    char: ":",
    minQueryLength: 2,
    items: (q) => emojiItems(q),
    empty: () => (emojiData() ? undefined : "Loading emoji…"),
    allow: (ed, range) => emojiAllowed(ed.state, range),
  });
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
