// The floating table toolbar: above the table when the gap there is free, else below it, else beside the caret's row;
// it never covers the text above the table or the row being edited. Mod-Alt-O focuses it; Esc returns to the cell.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import type { Editor } from "@tiptap/core";
import type { VirtualElement } from "@floating-ui/dom";
import {
  AlignHorizontalSpaceAround, ArrowDownAZ, Columns3, ListOrdered, MoveHorizontal, PaintBucket, PanelLeft, PanelTop, RectangleHorizontal, Rows3,
  StretchHorizontal, TableCellsMerge, TableCellsSplit, Trash2,
} from "lucide-react";
import { Popover } from "../../../ui/Popover";
import { keyLabel } from "../../../ui/keys";
import { FOCUS_WINDOW_MS, focusIsFree, focusWhenReady } from "../../../ui/focusWhenReady";
import type { TableLayout } from "../../../../schema/types";
import { colActions, rowActions, sortActions, tick, type TableAction } from "./actions";
import { Btn, MenuBtn, Swatches } from "./controls";
import { TipLayer } from "./Tip";
import { busOf } from "./bus";
import type { TableSnap } from "./useTable";

const ICON = 16;
const BAR_H = 36;
const GAP = 8;

const scrollParents = new WeakMap<Element, Element | null>();

function scrollParent(el: Element): Element | null {
  if (scrollParents.has(el)) return scrollParents.get(el)!;
  let p = el.parentElement;
  while (p && !/(auto|scroll)/.test(getComputedStyle(p).overflowY)) p = p.parentElement;
  scrollParents.set(el, p);
  return p;
}

/** The highest y the bar may occupy: below the scroll container's top and a sticky toolbar slot. */
function safeTop(wrapper: HTMLElement): number {
  const sp = scrollParent(wrapper);
  const slot = wrapper.closest(".os-doc-host")?.querySelector(":scope > .os-toolbar-slot");
  return Math.max(sp?.getBoundingClientRect().top ?? 0, slot?.getBoundingClientRect().bottom ?? 0);
}

function caretRow(editor: Editor): Element | null {
  const { node } = editor.view.domAtPos(editor.state.selection.head);
  const el = node instanceof Element ? node : node.parentElement;
  return el?.closest("tr") ?? null;
}

/** The bottom of what sits right above the table: the previous block, else the top of its container. */
function contentAbove(wrapper: HTMLElement): number {
  let prev = wrapper.previousElementSibling;
  while (prev && prev.getBoundingClientRect().height === 0) prev = prev.previousElementSibling;
  if (prev) return prev.getBoundingClientRect().bottom;
  return wrapper.parentElement?.getBoundingClientRect().top ?? Number.NEGATIVE_INFINITY;
}

function visibleBottom(wrapper: HTMLElement): number {
  const sp = scrollParent(wrapper)?.getBoundingClientRect().bottom ?? Number.POSITIVE_INFINITY;
  return Math.min(sp, window.innerHeight || Number.POSITIVE_INFINITY);
}

export interface BarSpace {
  table: DOMRect;
  /** The caret's row, when the caret is in a cell. */
  row: DOMRect | null;
  /** The highest y the bar may use (scroll container top, sticky toolbar). */
  safe: number;
  /** The bottom of the block above the table. */
  above: number;
  /** The lowest visible y. */
  bottom: number;
}

const under = (t: DOMRect, y: number) => new DOMRect(t.left, y + 2 * GAP + BAR_H, t.width, 0);

/** Where the bar's bottom edge sits (placement top-start): in the free gap above the table, else under the table,
 * else over the rows above the caret's, else under the caret's row. */
export function barSpot(s: BarSpace): DOMRect {
  const top = Math.max(s.safe, s.above);
  const fitsAbove = (y: number) => y - GAP - BAR_H >= top;
  if (fitsAbove(s.table.top)) return s.table;
  if (s.table.bottom + GAP + BAR_H <= s.bottom && s.table.bottom > s.safe) return under(s.table, s.table.bottom);
  if (s.row && fitsAbove(s.row.top)) return new DOMRect(s.table.left, s.row.top, s.table.width, s.row.height);
  return under(s.table, s.row?.bottom ?? s.table.bottom);
}

function barAnchor(editor: Editor, wrapper: HTMLElement): DOMRect {
  const table = (wrapper.querySelector(":scope > table") ?? wrapper).getBoundingClientRect();
  const row = caretRow(editor)?.getBoundingClientRect() ?? null;
  return barSpot({ table, row, safe: safeTop(wrapper) + 4, above: contentAbove(wrapper), bottom: visibleBottom(wrapper) });
}

/** The current cell colour as a dot under the bucket icon (read from the doc palette). */
function tokenDot(editor: Editor, token: string | null): CSSProperties | undefined {
  if (!token) return undefined;
  const doc = editor.view.dom.closest(".os-doc") ?? editor.view.dom;
  return { "--tbl-dot": getComputedStyle(doc).getPropertyValue(`--doc-c-${token}`) } as CSSProperties;
}

const LAYOUTS: { key: TableLayout; label: string; icon: typeof RectangleHorizontal }[] = [
  { key: "default", label: "Text width", icon: RectangleHorizontal },
  { key: "wide", label: "Wide", icon: StretchHorizontal },
  { key: "full", label: "Full width", icon: MoveHorizontal },
];

function layoutItems(s: TableSnap): TableAction[] {
  return LAYOUTS.map(({ key, label, icon: I }) => ({
    key,
    label,
    icon: <I size={ICON} />,
    checked: s.layout === key,
    hint: tick(s.layout === key),
    run: (ed: Editor) => void ed.chain().focus(undefined, { scrollIntoView: false }).osTableSetLayout(key).run(),
  }));
}

function onBarKey(e: KeyboardEvent<HTMLDivElement>, editor: Editor) {
  const all = [...e.currentTarget.querySelectorAll<HTMLElement>("button.os-ib")];
  const i = all.indexOf(document.activeElement as HTMLElement);
  const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: all.length - 1 }[e.key];
  if (e.key === "Escape") {
    e.preventDefault();
    editor.commands.focus();
  } else if (next !== undefined && i >= 0) {
    e.preventDefault();
    all[(next + all.length) % all.length]?.focus();
  }
}

/** The last Mod-Alt-o request per editor and until when it may still take focus (survives the bar remounting). */
const requests = new WeakMap<Editor, { value: number; until: number }>();

/** Notes the bus's request; one no bar has seen yet (made before this bar mounted) gets its window from now. */
function openRequest(editor: Editor): { value: number; until: number } {
  const value = busOf(editor).focusBar;
  let r = requests.get(editor);
  if (r?.value !== value) {
    r = { value, until: value ? Date.now() + FOCUS_WINDOW_MS : 0 };
    requests.set(editor, r);
  }
  return r;
}

/** Mod-Alt-o focuses the first control as soon as the bar can take it (mounted, shown, positioned). */
function useBarFocus(editor: Editor, root: HTMLDivElement | null, focusBar: number) {
  useEffect(() => {
    const r = openRequest(editor);
    if (r.until <= Date.now()) return;
    const first = () => root?.querySelector<HTMLElement>("button.os-ib:not([aria-disabled])");
    return focusWhenReady(first, () => focusIsFree(editor.view.dom, root), r.until, () => void (r.until = 0));
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- listed on purpose to re-run when they change
  }, [editor, root, focusBar]);
}

export interface ToolbarProps {
  editor: Editor;
  snap: TableSnap;
  show: boolean;
}

export function TableToolbar({ editor, snap, show }: ToolbarProps) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const wrapper = editor.view.nodeDOM(snap.pos) as HTMLElement | null;
  const pos = useRef(snap.pos);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  pos.current = snap.pos;
  const anchor = useMemo<VirtualElement | null>(() => {
    if (!wrapper) return null;
    const live = () => (wrapper.isConnected ? wrapper : ((editor.view.nodeDOM(pos.current) as HTMLElement | null) ?? wrapper));
    return { contextElement: wrapper, getBoundingClientRect: () => barAnchor(editor, live()) };
  }, [wrapper, editor]);
  useBarFocus(editor, root, busOf(editor).focusBar);
  // Keyboard users stay in the bar; a click (which never took focus) keeps the editor focused anyway.
  const run = (fn: (c: ReturnType<Editor["chain"]>) => ReturnType<Editor["chain"]>) => () => {
    const inBar = !!root?.contains(document.activeElement);
    void fn(inBar ? editor.chain() : editor.chain().focus(undefined, { scrollIntoView: false })).run();
  };
  const L = LAYOUTS.find((l) => l.key === snap.layout) ?? LAYOUTS[0]!;
  return (
    // oxlint-disable-next-line react/refs -- the anchor element is mounted before this opens
    <Popover open={show && !!anchor} anchor={anchor} placement="top-start" gap={GAP} className="os-tbl-bar" bar>
      <div ref={setRoot} className="os-tb os-tbl-tb" role="toolbar" aria-label={`Table tools (${keyLabel("Mod-Alt-o")})`} onKeyDown={(e) => onBarKey(e, editor)}>
        <Btn label="Header row" icon={<PanelTop size={ICON} />} pressed={snap.headerRow} onRun={run((c) => c.toggleHeaderRow())} />
        <Btn label="Header column" icon={<PanelLeft size={ICON} />} pressed={snap.headerCol} onRun={run((c) => c.toggleHeaderColumn())} />
        <Btn label="Numbered rows" icon={<ListOrdered size={ICON} />} pressed={snap.numbered} onRun={run((c) => c.osTableToggleNumbered())} />
        <span className="os-tb-sep" aria-hidden="true" />
        <MenuBtn label={`Layout: ${L.label}`} icon={<L.icon size={ICON} />} editor={editor} items={layoutItems(snap)} disabled={!snap.topLevel} />
        <MenuBtn
          label="Cell background"
          editor={editor}
          icon={
            <span className="os-tbl-bg-icon" style={tokenDot(editor, snap.background)}>
              <PaintBucket size={ICON} />
            </span>
          }
          render={(close) => (
            <Swatches
              autoFocus
              editor={editor}
              value={snap.background}
              onPick={(t) => {
                close();
                run((c) => c.osTableSetBackground(t))();
              }}
            />
          )}
        />
        <span className="os-tb-sep" aria-hidden="true" />
        <Btn label="Merge cells" icon={<TableCellsMerge size={ICON} />} disabled={!snap.canMerge} onRun={run((c) => c.mergeCells())} />
        <Btn label="Split cell" icon={<TableCellsSplit size={ICON} />} disabled={!snap.canSplit} onRun={run((c) => c.splitCell())} />
        <span className="os-tb-sep" aria-hidden="true" />
        <MenuBtn label="Row" icon={<Rows3 size={ICON} />} editor={editor} items={rowActions(snap)} />
        <MenuBtn label="Column" icon={<Columns3 size={ICON} />} editor={editor} items={colActions(snap)} />
        <MenuBtn label="Sort by this column" icon={<ArrowDownAZ size={ICON} />} editor={editor} items={sortActions(snap)} />
        <Btn label="Distribute columns evenly" icon={<AlignHorizontalSpaceAround size={ICON} />} onRun={run((c) => c.osTableDistribute())} />
        <span className="os-tb-sep" aria-hidden="true" />
        <Btn label="Delete table" className="os-tbl-danger" icon={<Trash2 size={ICON} />} onRun={run((c) => c.deleteTable())} />
      </div>
      <TipLayer root={root} />
    </Popover>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
