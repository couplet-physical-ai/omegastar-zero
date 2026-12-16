// Smart links: a bare URL becomes its label, then its page title as ONE closed undo step; Docs
// page URLs become pageLink chips, other links to this server stay bare (bug 17); Yjs-origin changes never look up.
import type { Mark, MarkType, Node as PMNode, Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { AddMarkStep, ReplaceStep } from "@tiptap/pm/transform";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { safeHref } from "../../../marks";
import { dispatchOwnStep } from "./history";
import { fromYjs, hrefOf, linkRuns, rootOf, type LinkRun } from "./runs";
import type { TitleSource } from "./titles";
import { isBareLinkText, isPerViewerLink, linkLabel, pageRefOf, type PageRef } from "./url";

/** Most links one paste titles (the rest keep their labels). */
export const MAX_PER_PASTE = 20;
/** Title lookups in flight at once, per editor. */
export const MAX_IN_FLIGHT = 5;

export interface SmartEntry {
  id: number;
  href: string;
  label: string;
  from: number;
  to: number;
  status: "pending" | "label";
}

interface SmartState {
  entries: SmartEntry[];
  decorations: DecorationSet;
}

interface SmartMeta {
  add?: SmartEntry[];
  remove?: number[];
  settle?: number[];
  own?: boolean;
}

interface Range {
  from: number;
  to: number;
}

export const smartKey = new PluginKey<SmartState>("osSmartLinks");
let nextId = 1;

const ownMeta = (tr: Transaction) => tr.getMeta(smartKey) as SmartMeta | undefined;

/** Is `entry` still exactly what was inserted (same text, same link)? */
function intact(doc: PMNode, entry: SmartEntry, type: MarkType): boolean {
  if (entry.from < 0 || entry.to > doc.content.size || entry.to - entry.from !== entry.label.length) return false;
  if (doc.textBetween(entry.from, entry.to, "\n", "\n") !== entry.label) return false;
  let same = true;
  doc.nodesBetween(entry.from, entry.to, (node) => {
    if (!node.isText) return true;
    const mark = type.isInSet(node.marks);
    if (!mark || hrefOf(mark) !== entry.href) same = false;
    return false;
  });
  return same;
}

function decorate(doc: PMNode, entries: readonly SmartEntry[]): DecorationSet {
  const pending = entries.filter((e) => e.status === "pending");
  if (pending.length === 0) return DecorationSet.empty;
  const attrs = { class: "os-fmt-pending", "aria-busy": "true" };
  return DecorationSet.create(doc, pending.map((e) => Decoration.inline(e.from, e.to, attrs)));
}

/** A position of `tr`'s step `index`, mapped to the end of `transactions`. */
function forward(trs: readonly Transaction[], at: number, tr: Transaction, index: number, pos: number, assoc: number): number {
  let mapped = tr.mapping.slice(index + 1).map(pos, assoc);
  for (const later of trs.slice(at + 1)) mapped = later.mapping.map(mapped, assoc);
  return mapped;
}

const isPaste = (root: Transaction) => root.getMeta("uiEvent") === "paste";

function skipped(tr: Transaction): boolean {
  return !tr.docChanged || ownMeta(tr) !== undefined || ownMeta(rootOf(tr))?.own === true;
}

/** Ranges where a paste inserted content, or autolink / a paste rule just added a link. */
function freshRanges(trs: readonly Transaction[], type: MarkType): Range[] {
  const ranges: Range[] = [];
  trs.forEach((tr, at) => {
    if (skipped(tr)) return;
    const root = rootOf(tr);
    tr.steps.forEach((step, index) => {
      const pasted = tr === root && isPaste(root) && step instanceof ReplaceStep && step.slice.size > 0;
      const linked = tr !== root && !tr.getMeta("preventAutolink") && step instanceof AddMarkStep && step.mark.type === type;
      if (!pasted && !linked) return;
      const s = step as ReplaceStep | AddMarkStep;
      const end = s instanceof ReplaceStep ? s.from + s.slice.size : s.to;
      ranges.push({ from: forward(trs, at, tr, index, s.from, -1), to: forward(trs, at, tr, index, end, 1) });
    });
  });
  return ranges.filter((r) => r.from < r.to);
}

function bareRunsIn(state: EditorState, type: MarkType, ranges: Range[]): LinkRun[] {
  const lo = Math.max(0, Math.min(...ranges.map((r) => r.from)));
  const hi = Math.min(state.doc.content.size, Math.max(...ranges.map((r) => r.to)));
  return linkRuns(state.doc, type, lo, hi)
    .filter((run) => ranges.some((r) => run.from >= r.from && run.to <= r.to))
    .filter((run) => safeHref(hrefOf(run.mark)) && isBareLinkText(run.text, hrefOf(run.mark)))
    .filter((run) => pageRefOf(hrefOf(run.mark)) !== null || !isPerViewerLink(hrefOf(run.mark)))
    .slice(0, MAX_PER_PASTE);
}

export function pageLinkNode(schema: Schema, ref: PageRef): PMNode | null {
  const type = schema.nodes.pageLink;
  return type ? type.create({ pageId: ref.pageId, targetBlockId: ref.targetBlockId }) : null;
}

/** Replace one bare run with a chip (page URL) or its label; returns the pending entry for a label. */
function convertRun(tr: Transaction, state: EditorState, run: LinkRun): (SmartEntry & { step: number }) | null {
  const href = hrefOf(run.mark);
  const ref = pageRefOf(href);
  const chip = ref ? pageLinkNode(state.schema, ref) : null;
  if (chip) {
    tr.replaceWith(run.from, run.to, chip);
    return null;
  }
  const label = linkLabel(href);
  if (label === "" || label.includes("://")) return null;
  const marks = state.doc.nodeAt(run.from)?.marks ?? [run.mark];
  tr.replaceWith(run.from, run.to, state.schema.text(label, marks));
  return { id: nextId++, href, label, from: run.from, to: run.from + label.length, status: "pending", step: tr.steps.length };
}

/** Convert each run, last first so earlier positions stay valid; entries are mapped to the final doc. */
function convertRuns(state: EditorState, runs: LinkRun[]): Transaction | null {
  const tr = state.tr;
  const added: (SmartEntry & { step: number })[] = [];
  for (const run of [...runs].toSorted((a, b) => b.from - a.from)) {
    const entry = convertRun(tr, state, run);
    if (entry) added.push(entry);
  }
  if (!tr.docChanged) return null;
  const add = added.map(({ step, ...e }) => {
    const m = tr.mapping.slice(step);
    return { ...e, from: m.map(e.from, 1), to: m.map(e.to, -1) };
  });
  return tr.setMeta(smartKey, { add, own: true } satisfies SmartMeta).setMeta("preventAutolink", true);
}

/** The appended transaction that turns fresh bare links into labels and chips (null when none). */
export function detectSmartLinks(trs: readonly Transaction[], state: EditorState): Transaction | null {
  const type = state.schema.marks.link;
  if (!type || !trs.some((t) => t.docChanged) || trs.some(fromYjs)) return null;
  const ranges = freshRanges(trs, type);
  if (ranges.length === 0) return null;
  const runs = bareRunsIn(state, type, ranges);
  return runs.length ? convertRuns(state, runs) : null;
}

/** In `tr`: replace `from..to` with a pending smart link to `href` (or a page chip). Returns the end position. */
export function insertSmartLink(tr: Transaction, from: number, to: number, href: string, keep: readonly Mark[] = []): number {
  const { schema } = tr.doc.type;
  const type = schema.marks.link;
  const ref = pageRefOf(href);
  const chip = ref ? pageLinkNode(schema, ref) : null;
  tr.setMeta("preventAutolink", true);
  if (chip) {
    tr.replaceWith(from, to, chip);
    return from + chip.nodeSize;
  }
  const marks = type!.create({ href }).addToSet(keep.filter((m) => m.type !== type));
  const text = isPerViewerLink(href) ? href : linkLabel(href);
  tr.replaceWith(from, to, schema.text(text, marks));
  if (text === href) return from + text.length;
  const prev = ownMeta(tr);
  const entry: SmartEntry = { id: nextId++, href, label: text, from, to: from + text.length, status: "pending" };
  tr.setMeta(smartKey, { ...prev, own: true, add: [...(prev?.add ?? []), entry] } satisfies SmartMeta);
  return from + text.length;
}

/** Swap a link's text for `text` as one undo step of its own ("Use page title"). */
export function replaceLinkText(view: EditorView, from: number, to: number, text: string): boolean {
  const { state } = view;
  const marks = state.doc.nodeAt(from)?.marks;
  if (!marks || text === "" || state.doc.textBetween(from, to) === text) return false;
  const tr = state.tr.replaceWith(from, to, state.schema.text(text, marks));
  tr.setMeta(smartKey, { own: true } satisfies SmartMeta).setMeta("preventAutolink", true);
  dispatchOwnStep(view, tr);
  return true;
}

export const smartEntries = (state: EditorState): readonly SmartEntry[] => smartKey.getState(state)?.entries ?? [];
export const pendingEntries = (state: EditorState) => smartEntries(state).filter((e) => e.status === "pending");

function mapEntries(tr: Transaction, entries: SmartEntry[], state: EditorState): SmartEntry[] {
  const type = state.schema.marks.link;
  if (!tr.docChanged || entries.length === 0 || !type) return entries;
  return entries.flatMap((e) => {
    const moved = { ...e, from: tr.mapping.map(e.from, 1), to: tr.mapping.map(e.to, -1) };
    return moved.to > moved.from && intact(state.doc, moved, type) ? [moved] : [];
  });
}

function applyMeta(entries: SmartEntry[], meta: SmartMeta | undefined): SmartEntry[] {
  if (!meta) return entries;
  let out = entries;
  if (meta.remove) out = out.filter((e) => !meta.remove?.includes(e.id));
  if (meta.settle) out = out.map((e) => (meta.settle?.includes(e.id) ? { ...e, status: "label" as const } : e));
  if (meta.add) out = [...out, ...meta.add];
  return out;
}

function applyState(tr: Transaction, value: SmartState, state: EditorState): SmartState {
  const entries = applyMeta(mapEntries(tr, value.entries, state), ownMeta(tr));
  if (entries.length === 0) return value.entries.length === 0 ? value : { entries, decorations: DecorationSet.empty };
  if (entries === value.entries && !tr.docChanged) return value;
  return { entries, decorations: decorate(state.doc, entries) };
}

/** Title lookups: at most MAX_IN_FLIGHT at a time; each result swaps in as its own undo step. */
function lookupView(view: EditorView, titles: TitleSource) {
  const started = new Set<number>();
  const queue: SmartEntry[] = [];
  let inflight = 0;
  let destroyed = false;
  const current = (id: number) => pendingEntries(view.state).find((e) => e.id === id);
  const settle = (id: number, title: string | null) => {
    const entry = destroyed ? undefined : current(id);
    if (!entry) return;
    const type = view.state.schema.marks.link;
    if (title && title !== entry.label && view.editable && intact(view.state.doc, entry, type!)) {
      const tr = view.state.tr.replaceWith(entry.from, entry.to, view.state.schema.text(title, view.state.doc.nodeAt(entry.from)?.marks));
      dispatchOwnStep(view, tr.setMeta(smartKey, { remove: [id], own: true } satisfies SmartMeta).setMeta("preventAutolink", true));
      return;
    }
    view.dispatch(view.state.tr.setMeta(smartKey, { settle: [id], own: true } satisfies SmartMeta).setMeta("addToHistory", false));
  };
  const pump = () => {
    if (destroyed) return;
    while (inflight < MAX_IN_FLIGHT && queue.length > 0) {
      const entry = queue.shift();
      if (!entry || !current(entry.id)) continue;
      inflight += 1;
      void titles.resolve(entry.href).then((title) => {
        inflight -= 1;
        settle(entry.id, title);
        pump();
      });
    }
  };
  const enqueue = (state: EditorState) => {
    for (const e of pendingEntries(state)) {
      if (started.has(e.id)) continue;
      started.add(e.id);
      queue.push(e);
    }
    pump();
  };
  enqueue(view.state);
  const destroy = () => {
    destroyed = true;
    queue.length = 0;
  };
  return { update: (v: EditorView) => enqueue(v.state), destroy };
}

export function smartLinksPlugin(titles: TitleSource): Plugin<SmartState> {
  return new Plugin<SmartState>({
    key: smartKey,
    state: {
      init: () => ({ entries: [], decorations: DecorationSet.empty }),
      apply: (tr, value, _old, state) => applyState(tr, value, state),
    },
    props: { decorations: (state) => smartKey.getState(state)?.decorations ?? DecorationSet.empty },
    appendTransaction: (trs, _old, state) => detectSmartLinks(trs, state),
    view: (view) => lookupView(view, titles),
  });
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
