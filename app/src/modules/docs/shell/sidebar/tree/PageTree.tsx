// The current doc space's page tree in the Docs sidebar: virtual rows, the page in front lit and revealed once,
// keyboard first (roving focus), inline create and rename, drag to move, a row menu, and hover prefetch.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { Plus } from "lucide-react";
import type { PageRef } from "../../../host/omega";
import { Menu } from "../../../host/menus";
import { isNarrowNow } from "../../../host/shell";
import { useMe, useTree } from "../../../data/hooks";
import { ancestorsOf, visibleRows, type Row, type TreeIndex } from "../../../data/tree";
import type { SpaceTree } from "../../../data/types";
import { docsRef, isPlainClick } from "../../nav";
import { DocsProblem, PageGlyph, Skeleton } from "../../ui";
import { treeKey, type KeyTarget } from "./keys";
import { canEditSpace, findByPrefix, parentOf, placeOf, shifted, titleOf } from "./model";
import { onNewPage } from "./newPage";
import { NoticeRow, ShareFor, type Notice } from "./Notice";
import { cancelWarm, warmOnPress, warmSoon } from "./prefetch";
import { rowMenu } from "./rowMenu";
import { TreeRow, type RowCtx } from "./TreeRow";
import { useDrag } from "./useDrag";
import { useExpanded } from "./expanded";
import { useTreeWrites, type Editing, type TreeNow, type TreeUi } from "./useTreeWrites";
import { useVirtual, type Gap } from "./useVirtual";
import "./tree.css";

export interface PageTreeProps {
  /** The space whose tree to show. */
  spaceKey: string;
  /** The page in front (lit, its ancestors expanded and scrolled into view). */
  currentPageId: string | null;
  /** Open a Docs view (a plain click on a row). */
  onOpen(ref: PageRef): void;
  /** What scrolls the tree; default the closest .side-scroll (one scrollbar for the column), else the tree itself. */
  scroller?: HTMLElement | null;
  /** A fixed viewport height in px where there is no layout (tests). */
  viewportHeight?: number;
}

export function PageTree(props: PageTreeProps) {
  return <TreeState key={props.spaceKey} {...props} />;
}

function TreeState(p: PageTreeProps) {
  const q = useTree(p.spaceKey);
  if (q.data && q.index) return <Tree {...p} tree={q.data} index={q.index} />;
  if (q.error && !q.loading)
    return (
      <div className="pt pt-state">
        <DocsProblem error={q.error} what="This space" onRetry={() => void q.refresh()} />
      </div>
    );
  return (
    <div className="pt pt-state">
      <Skeleton rows={6} />
    </div>
  );
}

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");
const TYPE_AHEAD_MS = 700;

/** The indices to draw: the window plus rows that must stay mounted (focused, being renamed, being dragged). */
function drawn(first: number, last: number, count: number, pins: (number | undefined)[]): number[] {
  const out: number[] = [];
  const end = Math.min(last, count);
  for (let i = first; i < end; i++) out.push(i);
  const extra = pins.filter((i): i is number => i !== undefined && (i < first || i >= end));
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
  return extra.length ? [...new Set([...out, ...extra])].sort((a, b) => a - b) : out;
}

/** Roving focus: one row is the tab stop; moving it by key also moves DOM focus (after it is drawn and in view). */
function useRovingFocus(body: { current: HTMLElement | null }, idx: Map<string, number>, reveal: (i: number) => void) {
  const [focusId, setFocusId] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);
  const want = useRef(false);
  const focusRow = useCallback((id: string | null) => {
    if (!id) return;
    want.current = true;
    setFocusId(id);
    setAsked((n) => n + 1);
  }, []);
  useLayoutEffect(() => {
    const i = focusId ? idx.get(focusId) : undefined;
    if (!want.current || i === undefined) return;
    want.current = false;
    reveal(i);
    body.current?.querySelector<HTMLElement>(`[data-id="${focusId}"]`)?.focus({ preventScroll: true });
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [asked, idx, focusId, reveal, body]);
  return { focusId, setFocusId, focusRow };
}

interface TreeProps extends PageTreeProps {
  tree: SpaceTree;
  index: TreeIndex;
}

function Tree(p: TreeProps) {
  const { spaceKey, currentPageId, index } = p;
  const canEdit = canEditSpace(p.tree.space.my_level);
  const exp = useExpanded(spaceKey);
  const rows = useMemo(() => visibleRows(index, exp.open), [index, exp.open]);
  const idx = useMemo(() => new Map(rows.map((r, i) => [r.node.id, i])), [rows]);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [noteH, setNoteH] = useState(0);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [sharing, setSharing] = useState<string | null>(null);

  const root = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLSpanElement>(null);
  const noteAfter = notice ? (notice.after ? idx.get(notice.after) : undefined) : undefined;
  const noteAt = notice ? (noteAfter ?? -1) + 1 : -1;
  const gap: Gap | null = useMemo(() => (noteAt >= 0 ? { at: noteAt, h: noteH || 64 } : null), [noteAt, noteH]);
  const v = useVirtual({ root, body, probe, scroller: p.scroller, count: rows.length, gap, viewportHeight: p.viewportHeight });
  const { focusId, setFocusId, focusRow } = useRovingFocus(body, idx, v.reveal);

  const maxDepth = useMe().data?.limits?.max_depth ?? null;
  const now = useRef<TreeNow>({ index, rows, maxDepth });
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  now.current = { index, rows, maxDepth };
  const opener = useRef(p.onOpen);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  opener.current = p.onOpen;
  const open = useCallback((id: string) => opener.current(docsRef.page(spaceKey, id)), [spaceKey]);
  const ui = useMemo<TreeUi>(() => ({ setEditing, setNotice, focusRow, expand: exp.expand, open, share: setSharing }), [focusRow, exp.expand, open]);
  const writes = useTreeWrites(spaceKey, now, ui);

  const dnd = useDrag({
    enabled: canEdit && !editing,
    rows: () => now.current.rows,
    index: () => now.current.index,
    gap: () => gap,
    body: () => body.current,
    scroller: v.scroller,
    geometry: v.geometry,
    onStart: () => (setNotice(null), setMenu(null), cancelWarm()),
    onDrop: writes.drop,
    onExpand: (id) => exp.expand([id]),
  });

  useCurrentPage(currentPageId, index, idx, exp.expand, v.reveal, setFocusId, body);
  useEffect(() => (canEdit ? onNewPage(spaceKey, writes.create) : undefined), [canEdit, spaceKey, writes]);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes, as in the Folio source
    if (editing && !index.byId.has(editing.id)) setEditing(null);
  }, [editing, index]);

  const live = useRef({ writes, dnd, exp, click: onRowClick });
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  live.current = { writes, dnd, exp, click: onRowClick };
  const ctx = useMemo<RowCtx>(
    () => ({
      click: (id, e) => live.current.click(id, e),
      toggle: (id) => live.current.exp.toggle(id),
      add: (id) => live.current.writes.create(id),
      menu: (id, x, y) => (setFocusId(id), setMenu({ id, x, y })),
      down: (id, e) => (warmOnPress(id, e.pointerType), live.current.dnd.onPointerDown(id, e)),
      hover: (id, on) => (on ? warmSoon(id) : cancelWarm(id)),
      commit: (id, title, fresh, refocus) => void live.current.writes.commit(id, title, fresh, refocus),
    }),
    // oxlint-disable-next-line react/memo-dependencies -- dependencies chosen on purpose, as in the Folio source
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );

  function onRowClick(id: string, e: MouseEvent) {
    if (dnd.consumeClick()) return void e.preventDefault();
    setFocusId(id);
    if (!isPlainClick(e)) return;
    e.preventDefault();
    // In the phone drawer a page with sub-pages also opens in place, so you can keep drilling down.
    if (isNarrowNow() && rows.some((r) => r.node.id === id && r.hasChildren) && !exp.open.has(id)) exp.expand([id]);
    open(id);
  }

  const typed = useRef({ text: "", at: 0 });
  const keyTarget = (at: number): KeyTarget => ({
    rows,
    at,
    canEdit,
    go: (i) => {
      const r = rows[Math.max(0, Math.min(rows.length - 1, i))];
      if (r) focusRow(r.node.id);
    },
    expand: (id) => exp.expand([id]),
    collapse: exp.collapse,
    parent: (id) => {
      const n = index.byId.get(id);
      return idx.get((n && parentOf(index, n)) ?? "") ?? at;
    },
    open,
    rename: (id) => setEditing({ id, fresh: false }),
    menu: (id) => openMenuAt(id),
    shift: writes.shift,
    find: (ch) => {
      const t = Date.now();
      const text = t - typed.current.at < TYPE_AHEAD_MS ? typed.current.text + ch : ch;
      typed.current = { text, at: t };
      const i = findByPrefix(rows, text.length === 1 ? at + 1 : at, text);
      if (i >= 0) focusRow(rows[i]?.node.id ?? "");
    },
  });

  function openMenuAt(id: string) {
    const r = body.current?.querySelector(`[data-id="${id}"]`)?.getBoundingClientRect();
    setMenu({ id, x: (r?.left ?? 0) + 24, y: r?.bottom ?? 0 });
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement) return;
    const at = idx.get(focusId ?? "") ?? idx.get(currentPageId ?? "") ?? 0;
    if (!treeKey(e, keyTarget(at))) return;
    e.preventDefault();
    e.stopPropagation();
  };

  const onFocus = (e: FocusEvent) => {
    const id = (e.target as HTMLElement).dataset?.id;
    if (!id || e.target instanceof HTMLInputElement) return;
    setFocusId(id);
    warmSoon(id);
  };

  const shown = useRef(notice);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  shown.current = notice;
  const closeNotice = useCallback(() => {
    const n = shown.current;
    setNotice(null);
    if (n?.kind === "ask" && n.after) focusRow(n.after);
  }, [focusRow]);

  if (!rows.length) return <Empty canEdit={canEdit} onCreate={() => writes.create(null)} root={root} />;

  const tabStop = focusId && idx.has(focusId) ? focusId : currentPageId && idx.has(currentPageId) ? currentPageId : (rows[0]?.node.id ?? "");
  const items = drawn(v.first, v.last, rows.length, [idx.get(tabStop), idx.get(editing?.id ?? ""), idx.get(dnd.drag?.id ?? "")]);
  const shiftAt = (i: number) => (gap && i >= gap.at ? gap.h : 0);
  const d = dnd.drag?.drop ?? null;
  const dragged = dnd.drag ? index.byId.get(dnd.drag.id) : undefined;

  return (
    <div className={cx("pt", v.own && "own", dnd.drag && "dragging")} ref={root}>
      <span className="pt-probe" ref={probe} aria-hidden />
      <div className="pt-body" ref={body} style={{ height: `calc(${rows.length} * var(--pt-row-h) + ${gap?.h ?? 0}px)` }}>
        <div className="pt-rows" role="tree" aria-label={`Pages in ${p.tree.space.name}`} onKeyDown={onKeyDown} onFocus={onFocus} onBlur={() => cancelWarm()}>
          {items.map((i) => rows[i] && (
            <RowAt key={rows[i].node.id} row={rows[i]} i={i} p={{ index, spaceKey, currentPageId, tabStop, editing, canEdit, drop: d, dragId: dnd.drag?.id, shift: shiftAt(i), ctx }} />
          ))}
        </div>
        {notice && gap && (
          <NoticeRow notice={notice} depth={noteAfter !== undefined ? (rows[noteAfter]?.depth ?? 0) : 0} top={`calc(${gap.at} * var(--pt-row-h))`} onClose={closeNotice} onHeight={setNoteH} />
        )}
        {d && d.zone !== "inside" && <DropLine d={d} shift={shiftAt(d.zone === "after" ? d.index + 1 : d.index)} />}
      </div>
      {dragged &&
        createPortal(
          <div ref={dnd.ghost} className="pt-ghost" aria-hidden>
            <PageGlyph icon={dragged.icon} size={14} />
            <span>{titleOf(dragged)}</span>
          </div>,
          document.body,
        )}
      {sharing && <ShareFor id={sharing} onClose={() => setSharing(null)} />}
      {menu && index.byId.has(menu.id) && <Menu x={menu.x} y={menu.y} label={`Actions for “${titleOf(index.byId.get(menu.id))}”`} items={menuFor(menu.id)} onClose={() => setMenu(null)} />}
    </div>
  );

  function menuFor(id: string) {
    const n = index.byId.get(id)!;
    const acts = {
      open: () => open(id),
      child: () => writes.create(id),
      rename: () => setEditing({ id, fresh: false }),
      copy: () => writes.copyLink(id),
      up: () => writes.shift(id, -1),
      down: () => writes.shift(id, 1),
      trash: () => writes.trash(id),
    };
    return rowMenu(acts, { canEdit, canUp: !!shifted(index, n, -1), canDown: !!shifted(index, n, 1) });
  }
}

interface RowAtShared {
  index: TreeIndex;
  spaceKey: string;
  currentPageId: string | null;
  tabStop: string;
  editing: Editing | null;
  canEdit: boolean;
  drop: { parent: string | null; zone: string } | null;
  dragId: string | undefined;
  shift: number;
  ctx: RowCtx;
}

/** Row `i` with only primitive props, so the memoised row skips redraws while the window scrolls. */
function RowAt({ row, i, p }: { row: Row; i: number; p: RowAtShared }) {
  const id = row.node.id;
  const { pos, size } = placeOf(p.index, row.node);
  return (
    <TreeRow
      node={row.node}
      space={p.spaceKey}
      depth={row.depth}
      hasChildren={row.hasChildren}
      expanded={row.expanded}
      index={i}
      shift={p.shift}
      pos={pos}
      size={size}
      on={id === p.currentPageId}
      tabStop={id === p.tabStop}
      editing={p.editing?.id === id}
      fresh={p.editing?.id === id && p.editing.fresh}
      dropInto={p.drop?.zone === "inside" && p.drop.parent === id}
      dragging={p.dragId === id}
      canEdit={p.canEdit}
      ctx={p.ctx}
    />
  );
}

/** The 2px line where a dropped page lands, indented to the depth it will sit at. */
function DropLine({ d, shift }: { d: { index: number; zone: string; depth: number }; shift: number }) {
  const at = d.zone === "after" ? d.index + 1 : d.index;
  return <span className="pt-line" style={{ top: `calc(${at} * var(--pt-row-h) + ${shift}px - 1px)`, ["--d" as string]: d.depth }} aria-hidden />;
}

function Empty({ canEdit, onCreate, root }: { canEdit: boolean; onCreate(): void; root: { current: HTMLDivElement | null } }) {
  return (
    <div className="pt pt-empty" ref={root}>
      {canEdit ? (
        <button type="button" className="pt-first" onClick={onCreate}>
          <Plus size={14} aria-hidden />
          <span>Create the first page</span>
        </button>
      ) : (
        <span className="pt-none">No pages yet</span>
      )}
    </div>
  );
}

/** The page in front: its ancestors open and it scrolls into view once per page (not on every redraw). */
function useCurrentPage(
  id: string | null,
  index: TreeIndex,
  idx: Map<string, number>,
  expand: (ids: readonly string[]) => void,
  reveal: (i: number, how?: "nearest" | "center") => void,
  setFocusId: (id: string) => void,
  body: { current: HTMLElement | null },
) {
  const opened = useRef<string | null>(null);
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (!id || opened.current === id || !index.byId.has(id)) return;
    opened.current = id;
    const up = ancestorsOf(index, id).map((n) => n.id);
    if (up.length) expand(up);
    if (!body.current?.contains(document.activeElement)) setFocusId(id);
  }, [id, index, expand, setFocusId, body]);
  useLayoutEffect(() => {
    const i = id ? idx.get(id) : undefined;
    if (!id || shown.current === id || i === undefined) return;
    shown.current = id;
    reveal(i, "nearest");
  }, [id, idx, reveal]);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
