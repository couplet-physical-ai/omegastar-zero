// The link mark without @tiptap/extension-link and linkifyjs (−9 KB gz): Tiptap's autolink, paste rule and
// link-on-paste behaviour, with the explicit-scheme linkifier (only http(s) URLs become links).
import { Mark, combineTransactionSteps, findChildrenInRange, getChangedRanges, getMarksBetween, markPasteRule, type PasteRuleMatch } from "@tiptap/core";
import type { MarkType } from "@tiptap/pm/model";
import { isHistoryTransaction } from "@tiptap/pm/history";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { AddMarkStep, ReplaceStep, type Transform } from "@tiptap/pm/transform";
import { linkifySegments } from "./paste/linkify";
import { fromYjs } from "./features/format/links/runs";
import { hasUserinfo } from "./features/format/links/userinfo";

const WS = /[\0- \u00a0\u1680\u180e\u2000-\u2029\u205f\u3000]/;
const WS_END = new RegExp(`${WS.source}$`);
const WS_TRAILING = new RegExp(`${WS.source}+$`);

export interface FoundLink {
  start: number;
  end: number;
  href: string;
}

/** Every allowed http(s) link in `text`, with offsets. */
export function findLinks(text: string, allowed: (href: string) => boolean): FoundLink[] {
  const out: FoundLink[] = [];
  let at = 0;
  for (const seg of linkifySegments(text)) {
    if (seg.kind === "url" && allowed(seg.href)) out.push({ start: at, end: at + seg.text.length, href: seg.href });
    at += seg.text.length;
  }
  return out;
}

/** A word autolinks when it is one link, optionally wrapped in () or [] (Tiptap's isValidLinkStructure), and
 * may end in sentence punctuation that stays text ("see https://x.y/z." links `…/z`). */
function wordLink(word: string, allowed: (href: string) => boolean): FoundLink | null {
  const inner = ["()", "[]"].includes(word[0]! + word.at(-1)!) ? word.slice(1, -1) : word;
  const links = findLinks(inner, allowed);
  if (links.length !== 1 || links[0]!.start !== 0 || !/^[.,;:!?…]*$/.test(inner.slice(links[0]!.end))) return null;
  const shift = inner === word ? 0 : 1;
  return { ...links[0]!, start: links[0]!.start + shift, end: links[0]!.end + shift };
}

/** Typed whitespace after a link must not carry the link mark (pasted "url " keeps the space plain). */
function unlinkTrailingWhitespace(tr: Transaction, range: { from: number; to: number }, type: MarkType): void {
  const end = tr.doc.resolve(range.to);
  if (!end.nodeBefore?.isText) return;
  const trailing = tr.doc.textBetween(range.from, range.to, "\ufffc", "\ufffc").match(WS_TRAILING)?.[0];
  if (!trailing) return;
  const from = range.to - trailing.length;
  const marks = getMarksBetween(from, range.to, tr.doc).filter((m) => m.mark.type === type);
  if (!marks.length || (end.nodeAfter && marks.some((m) => m.mark.isInSet(end.nodeAfter!.marks)))) return;
  const stored = tr.storedMarks;
  tr.removeMark(from, range.to, type);
  tr.setStoredMarks(stored);
  if (tr.selection.empty && tr.selection.from === range.to) tr.removeStoredMark(type);
}

function insertedRanges(transform: Transform): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  transform.steps.forEach((step, i) => {
    if (!(step instanceof ReplaceStep) || !step.slice.size) return;
    const map = transform.mapping.slice(i + 1);
    const from = map.map(step.from, 1);
    const to = map.map(step.from + step.slice.size, -1);
    if (from < to) out.push({ from, to });
  });
  return out.toSorted((a, b) => b.to - a.to);
}

/** The text of the changed textblock up to the change, when the change ends in whitespace (or splits blocks). */
function textBeforeChange(state: EditorState, range: { from: number; to: number }): { pos: number; text: string } | null {
  const blocks = findChildrenInRange(state.doc, range, (n) => n.isTextblock);
  if (!blocks.length) return null;
  const block = blocks[0];
  if (blocks.length > 1) return { pos: block!.pos, text: state.doc.textBetween(block!.pos, block!.pos + block!.node.nodeSize, undefined, " ") };
  if (!WS_END.test(state.doc.textBetween(range.from, range.to, " ", " "))) return null;
  return { pos: block!.pos, text: state.doc.textBetween(block!.pos, range.to, undefined, " ") };
}

function linkLastWord(tr: Transaction, state: EditorState, range: { from: number; to: number }, type: MarkType, allowed: (href: string) => boolean): void {
  const before = textBeforeChange(state, range);
  const word = before?.text.split(WS).filter(Boolean).at(-1);
  const link = word ? wordLink(word, allowed) : null;
  if (!before || !word || !link) return;
  const base = before.pos + before.text.lastIndexOf(word) + 1;
  const from = base + link.start;
  const to = base + link.end;
  const code = state.schema.marks.code;
  if (code && state.doc.rangeHasMark(from, to, code)) return;
  if (getMarksBetween(from, to, state.doc).some((m) => m.mark.type === type)) return;
  tr.addMark(from, to, type.create({ href: link.href }));
}

function autolink(type: MarkType, allowed: (href: string) => boolean): Plugin {
  return new Plugin({
    key: new PluginKey("autolink"),
    appendTransaction: (trs, oldState, newState) => {
      const changed = trs.some((t) => t.docChanged) && !oldState.doc.eq(newState.doc);
      if (!changed || trs.some((t) => t.getMeta("preventAutolink"))) return;
      const { tr } = newState;
      const transform = combineTransactionSteps(oldState.doc, [...trs]);
      if (!trs.some(isHistoryTransaction)) insertedRanges(transform).forEach((r) => unlinkTrailingWhitespace(tr, r, type));
      getChangedRanges(transform).forEach(({ newRange }) => linkLastWord(tr, newState, newRange, type, allowed));
      return tr.steps.length ? tr : undefined;
    },
  });
}

/** Meta of a local, doc-unchanged transaction: a link with credentials was pasted over a selection. */
export const LINK_REFUSED = "osLinkRefused";

const refusedPaste = (text: string) => /^https?:\/\/\S+$/i.test(text.trim()) && hasUserinfo(text);
const inCode = (state: EditorState) => !!state.selection.$from.parent.type.spec.code || state.selection.$from.marks().some((m) => m.type.spec.code);

/** Pasting exactly one URL over a selection links the selection; one with credentials keeps the selection and
 * opens the link form refused (LINK_REFUSED). In code, a paste is always the text. */
function linkOnPaste(type: MarkType, allowed: (href: string) => boolean): Plugin {
  return new Plugin({
    key: new PluginKey("handlePasteLink"),
    props: {
      handlePaste: (view, _event, slice) => {
        if (view.state.selection.empty || inCode(view.state)) return false;
        let text = "";
        slice.content.forEach((n) => void (text += n.textContent));
        if (refusedPaste(text)) {
          view.dispatch(view.state.tr.setMeta(LINK_REFUSED, true));
          return true;
        }
        const link = findLinks(text, allowed).find((l) => l.start === 0 && l.end === text.length);
        if (!text || !link) return false;
        const { from, to } = view.state.selection;
        view.dispatch(view.state.tr.addMark(from, to, type.create({ href: link.href })));
        return true;
      },
    },
  });
}

/** Ranges a transaction batch touched: replaced content plus added marks (mark steps have no position map). */
function touched(transform: Transform): { from: number; to: number }[] {
  const out = getChangedRanges(transform).map((c) => c.newRange);
  transform.steps.forEach((step, i) => {
    if (!(step instanceof AddMarkStep)) return;
    const map = transform.mapping.slice(i + 1);
    out.push({ from: map.map(step.from, 1), to: map.map(step.to, -1) });
  });
  return out;
}

/** A local change (programmatic setMark, set content, an import) that leaves a refused link drops the mark and
 * keeps the text, out of undo. Yjs-origin changes are never rewritten here (N clients would each write the same fix):
 * a peer's refused link stays in the doc and renders as plain text (renderHTML, DocStatic). */
function linkGuard(type: MarkType, allowed: (href: string) => boolean): Plugin {
  return new Plugin({
    key: new PluginKey("osLinkGuard"),
    appendTransaction: (trs, oldState, newState) => {
      if (!trs.some((t) => t.docChanged) || trs.some(fromYjs)) return;
      const { tr } = newState;
      for (const r of touched(combineTransactionSteps(oldState.doc, [...trs]))) {
        newState.doc.nodesBetween(r.from, Math.min(r.to, newState.doc.content.size), (node, pos) => {
          const m = node.isText ? type.isInSet(node.marks) : undefined;
          if (m && !allowed(m.attrs.href)) tr.removeMark(pos, pos + node.nodeSize, m);
        });
      }
      return tr.steps.length ? tr.setMeta("preventAutolink", true).setMeta("addToHistory", false) : undefined;
    },
  });
}

/** Base link mark; impl/marks.ts adds the schema attributes and DOM. */
export const LinkBase = Mark.create<{ isAllowedUri: (href: string) => boolean }>({
  name: "link",
  priority: 1000,
  keepOnSplit: false,
  exitable: true,
  inclusive: false,
  addOptions: () => ({ isAllowedUri: () => false }),
  parseHTML() {
    return [{ tag: "a[href]", getAttrs: (dom) => (this.options.isAllowedUri((dom as HTMLElement).getAttribute("href") ?? "") ? null : false) }];
  },
  addPasteRules() {
    const allowed = this.options.isAllowedUri;
    const find = (text: string): PasteRuleMatch[] => findLinks(text, allowed).map((l) => ({ index: l.start, text: text.slice(l.start, l.end), data: { href: l.href } }));
    return [markPasteRule({ find, type: this.type, getAttributes: (m) => ({ href: (m.data as { href?: string } | undefined)?.href }) })];
  },
  addProseMirrorPlugins() {
    const allowed = this.options.isAllowedUri;
    return [linkGuard(this.type, allowed), autolink(this.type, allowed), linkOnPaste(this.type, allowed)];
  },
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
