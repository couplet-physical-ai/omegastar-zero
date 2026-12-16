// Table size limits (tableDom.ts): the page plan (collapsed tables), the floor (read-only past it) and the authoring
// cap. Peers' (y-sync) transactions always pass; a local refusal is whole, said here and shown by Refused.tsx.
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { NodeSelection, Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { TableMap } from "@tiptap/pm/tables";
import type { Step } from "@tiptap/pm/transform";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { fitRows, MAX_AUTHOR_CELLS, MAX_TABLE_CELLS, pagePlan, rowSpans, shownTables, type Fit, type Painted, type RowSpans } from "../../../tableDom";
import { sayRefused } from "./bus";

export const AUTHOR_CAP_TEXT = "Tables can have up to 20,000 cells, so nothing was changed.";
export const FLOOR_EDIT_TEXT = "Tables with more than 100,000 cells can't be edited here, so nothing was changed.";
export const BUDGET_TEXT = "Read-only here: this page's tables are too large to edit them all (over 1,000,000 cells)";
/** Slots of prosemirror-tables maps the editor builds for one page, in document order; later tables get none. */
const MAX_MAPPED = 1_000_000;

const isTable = (n: PMNode) => n.type.spec.tableRole === "table";
const fits = new WeakMap<PMNode, Fit>();
const rows = new WeakMap<PMNode, RowSpans>();

/** A row's spans, once per row version: a step inside one cell recounts that row only. */
function spansOf(row: PMNode): RowSpans {
  let s = rows.get(row);
  if (!s) rows.set(row, (s = rowSpans(row.childCount, (c) => row.child(c).attrs)));
  return s;
}

/** The rows within the floor, once per table version (O(rows) after a step); reads rows only until it is passed. */
export function fitTable(table: PMNode): Fit {
  let f = fits.get(table);
  if (!f) fits.set(table, (f = fitRows(table.childCount, (i) => spansOf(table.child(i)))));
  return f;
}

/** Slots, exact up to the floor (past it: floor + 1, and that table is read-only anyway). */
const cellCount = (t: PMNode) => (fitTable(t).over ? MAX_TABLE_CELLS + 1 : fitTable(t).cells);
const isBig = (n: PMNode) => isTable(n) && fitTable(n).over;

const shownNodes = new WeakSet<PMNode>();
const NOTHING: Painted = [0, 0];
const paintedIn = new WeakMap<PMNode, Painted>();
/** Cells and rows a block paints in tables, nested ones too (as DocStatic's `painted`), per node version: a
 * keystroke re-walks only the blocks it changed. */
function painted(n: PMNode): Painted {
  if (isTable(n)) return [fitTable(n).cells, fitTable(n).rows];
  if (n.isTextblock || n.isLeaf) return NOTHING;
  let sum = paintedIn.get(n);
  if (sum) return sum;
  const s: Painted = [0, 0];
  n.forEach((c) => {
    const [a, b] = painted(c);
    s[0] += a;
    s[1] += b;
  });
  paintedIn.set(n, s);
  return s;
}
const shown = (n: PMNode) => shownNodes.has(n) || shownTables.has(n.attrs.blockId as string);

interface Plan {
  hidden: ReadonlySet<PMNode>;
  /** A node decoration per collapsed table, so ProseMirror calls its view's update() when the plan changes. */
  decos: DecorationSet | null;
  /** Tables under the floor past the page's map budget: no map, read-only like one past the floor. */
  unmapped: ReadonlySet<PMNode>;
}
const NONE: ReadonlySet<PMNode> = new Set();
const planKey = new PluginKey<Plan>("osTableLimits");

type Tables = { total: number; list: [PMNode, number][] };
const NO_TABLES: Tables = { total: 0, list: [] };
const tablesIn = new WeakMap<PMNode, Tables>();

/** A block's tables under the floor, nested ones too, in document order with their slots (once per version). */
function tablesOf(n: PMNode): Tables {
  if (n.isTextblock || n.isLeaf) return NO_TABLES;
  let t = tablesIn.get(n);
  if (t) return t;
  const list: [PMNode, number][] = isTable(n) && !fitTable(n).over ? [[n, fitTable(n).cells]] : [];
  n.forEach((c) => {
    for (const e of tablesOf(c).list) list.push(e);
  });
  t = list.length ? { total: list.reduce((s, e) => s + e[1], 0), list } : NO_TABLES;
  tablesIn.set(n, t);
  return t;
}

/** Once the budget is spent every later table is out, small ones too (cached per block: a keystroke adds O(blocks)). */
function unmappedOf(doc: PMNode): ReadonlySet<PMNode> {
  let left = MAX_MAPPED;
  const out = new Set<PMNode>();
  doc.forEach((b) => {
    const t = tablesOf(b);
    if (t.total <= left) return void (left -= t.total);
    for (const [n, c] of t.list) if ((left -= c) < 0) out.add(n);
  });
  return out.size ? out : NONE;
}

/** The unmapped tables of every live editor's newest state (set in apply: fixTables reads them right after). */
const plans = new Set<() => ReadonlySet<PMNode>>();
/** A table that gets no prosemirror-tables map: past the floor, or past its page's map budget. */
export function noMap(t: PMNode): boolean {
  if (fitTable(t).over) return true;
  for (const p of plans) if (p().has(t)) return true;
  return false;
}

/** prosemirror-tables builds every map in TableMap.get (pinned by mapPin.test.ts, with its version): such a table
 * gets an empty map, never cached by the library, so fixTables and the table plugins find nothing to do. */
const EMPTY_MAP = new TableMap(0, 0, [], null);
const realGet = TableMap.get.bind(TableMap);
TableMap.get = (table: PMNode) => (noMap(table) ? EMPTY_MAP : realGet(table));

/** As DocStatic: the top-level blocks past the bound, and in them every table not shown (each count cached). */
function planFor(doc: PMNode): Plan {
  const unmapped = unmappedOf(doc);
  const over = pagePlan(doc.content.content, painted, shown);
  if (!over.size) return { hidden: NONE, decos: null, unmapped };
  const hidden = new Set<PMNode>();
  const decos: Decoration[] = [];
  const hide = (n: PMNode, pos: number) => {
    if (!isTable(n)) return !n.isTextblock;
    if (!shown(n)) {
      hidden.add(n);
      decos.push(Decoration.node(pos, pos + n.nodeSize, {}));
    }
    return false;
  };
  doc.forEach((n, pos) => {
    if (over.has(n) && hide(n, pos)) n.descendants((c, p) => hide(c, pos + 1 + p));
  });
  return { hidden, decos: DecorationSet.create(doc, decos), unmapped };
}

/** A selection that lands inside a table without a map (find, a command) becomes that table, selected whole. */
function outOfNoMap(state: EditorState): Transaction | null {
  const $p = state.selection.$from;
  for (let d = 1; d <= $p.depth; d += 1) if (isTable($p.node(d)) && noMap($p.node(d))) return state.tr.setSelection(NodeSelection.create(state.doc, $p.before(d)));
  return null;
}

export const isHiddenTable = (state: EditorState, t: PMNode): boolean => !!planKey.getState(state)?.hidden.has(t);

/** "Show table": paints it in full here, and for this page (static included) by its blockId. */
export function showTable(view: EditorView, t: PMNode): void {
  shownNodes.add(t);
  if (typeof t.attrs.blockId === "string") shownTables.add(t.attrs.blockId);
  view.dispatch(view.state.tr.setMeta(planKey, true));
}

/** Whether `pos` lies inside a table past the floor (its rows, cells, or its own attributes). */
function inBigTable(doc: PMNode, pos: number): boolean {
  const $p = doc.resolve(pos);
  for (let d = $p.depth; d > 0; d -= 1) if (isBig($p.node(d))) return true;
  return false;
}

function rangeHasBig(doc: PMNode, from: number, to: number): boolean {
  let hit = false;
  doc.nodesBetween(from, to, (n) => {
    hit ||= isBig(n);
    return !hit && !n.isTextblock;
  });
  return hit;
}

type StepAt = { from?: number; to?: number; gapFrom?: number; gapTo?: number; pos?: number; mark?: unknown };
const nums = (...xs: (number | undefined)[]) => xs.filter((x): x is number => typeof x === "number");

/** A mark step changes everything in its range; others touch their end points (a whole table deleted or moved
 * has both outside it); attribute steps touch the node they change (pos + 1 is inside it). */
function hitsBig(step: Step, doc: PMNode): boolean {
  const s = step as unknown as StepAt;
  if (s.mark !== undefined && typeof s.from === "number") return rangeHasBig(doc, s.from, s.to ?? s.from);
  const at = nums(s.from, s.to, s.gapFrom, s.gapTo);
  return (at.length ? at : nums(s.pos === undefined ? undefined : s.pos + 1)).some((p) => inBigTable(doc, p));
}

type Removed = (t: PMNode) => number;

/** Cells of the tables a transaction took out whole, by node and blockId: a move takes one out and puts it back. */
function removedTables(tr: Transaction): Removed {
  const seen = new Map<unknown, number>();
  const note = (n: PMNode) => [n, n.attrs.blockId].forEach((k) => k && seen.set(k, Math.max(seen.get(k) ?? 0, cellCount(n))));
  tr.steps.forEach((step, i) =>
    step.getMap().forEach((from, to) =>
      tr.docs[i]!.nodesBetween(from, to, (n, pos) => {
        if (isTable(n) && pos >= from && pos + n.nodeSize <= to) note(n);
        return !n.isTextblock;
      }),
    ),
  );
  return (t) => Math.max(seen.get(t) ?? 0, seen.get(t.attrs.blockId) ?? 0);
}

const oldCells = (doc: PMNode, pos: number) => {
  const t = doc.nodeAt(pos);
  return t && isTable(t) ? cellCount(t) : 0;
};

/** A table around the change is compared with itself before; one inside it with what the transaction removed. */
function stepGrows(step: Step, before: PMNode, after: PMNode, removed: () => Removed): boolean {
  const map = step.getMap();
  const back = map.invert();
  let grew = false;
  map.forEach((_a, _b, from, to) =>
    after.nodesBetween(from, to, (n, pos) => {
      if (grew || !isTable(n) || cellCount(n) <= MAX_AUTHOR_CELLS) return !grew && !n.isTextblock;
      grew = cellCount(n) > (pos < from ? oldCells(before, back.map(pos)) : removed()(n));
      return !grew;
    }),
  );
  return grew;
}

function refusal(tr: Transaction): string | null {
  const docs = [...tr.docs, tr.doc];
  if (tr.steps.some((s, i) => hitsBig(s, docs[i]!))) return FLOOR_EDIT_TEXT;
  let removed: Removed | null = null;
  const lazy = () => (removed ??= removedTables(tr));
  return tr.steps.some((s, i) => stepGrows(s, docs[i]!, docs[i + 1]!, lazy)) ? AUTHOR_CAP_TEXT : null;
}

const isRemote = (tr: Transaction) => !!(tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined)?.isChangeOrigin;

/** Made on the first refusal, beside the editor (announce.ts's pattern). */
function makeRegion(view: EditorView): HTMLElement {
  const el = document.createElement("div");
  el.className = "os-sr os-tbl-said";
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  view.dom.after(el);
  return el;
}

/** Refusals are said for transactions built on the view's doc: a person's edit or a command. An appended one (a
 * blockId or fixTables pass over a table past the floor) is built on a newer doc and is refused quietly. */
export function limitsPlugin(editor: Editor): Plugin<Plan> {
  let view: EditorView | null = null;
  let region: HTMLElement | null = null;
  let n = 0;
  const say = (text: string) =>
    queueMicrotask(() => {
      if (editor.isDestroyed) return;
      region ??= makeRegion(editor.view);
      n += 1;
      region.textContent = text + (n % 2 ? "\u00a0" : "");
      sayRefused(editor, text);
    });
  let latest = NONE;
  const get = () => latest;
  plans.add(get);
  (editor as Partial<Editor>).on?.("destroy", () => plans.delete(get));
  const plan = (doc: PMNode) => {
    const p = planFor(doc);
    latest = p.unmapped;
    return p;
  };
  return new Plugin<Plan>({
    key: planKey,
    state: {
      init: (_c, state) => plan(state.doc),
      apply: (tr, prev, _old, state) => (tr.docChanged || tr.getMeta(planKey) ? plan(state.doc) : prev),
    },
    appendTransaction: (trs, _old, state) => (trs.some((t) => t.selectionSet || t.docChanged) ? outOfNoMap(state) : null),
    props: { decorations: (state) => planKey.getState(state)?.decos },
    filterTransaction: (tr) => {
      if (!tr.docChanged || isRemote(tr)) return true;
      const why = refusal(tr);
      if (why && tr.before === view?.state.doc) say(why);
      return !why;
    },
    view: (v) => {
      view = v;
      return { destroy: () => region?.remove() };
    },
  });
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
