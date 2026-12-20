import {
  createSortedRowModel,
  rowSortingFeature,
  sortFn_alphanumeric,
  sortFn_basic,
  type RowData,
  type SortingState,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import { measureElement, observeElementRect, useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";

import { cx } from "../../ui";

export interface VColumn<T> {
  id: string;
  header: string;
  cell: (row: T) => ReactNode;
  /** The value rows sort by; columns without one do not sort. */
  sortBy?: (row: T) => number | string | null;
  /** Sort the largest first on the first click, as for usage. */
  descFirst?: boolean;
  width?: number | string;
  align?: "right";
  /** 0 always shows; 1 shows from 980px of table width, 2 from 1180px, 3 from 1320px. */
  pri?: 0 | 1 | 2 | 3;
  /** The label beside the value when a phone stacks the row; defaults to the header. */
  label?: string | null;
  /** On a phone the cell spans the card: the row's title line or a meter. */
  wide?: boolean;
  className?: string;
}

export interface VirtualTableProps<T extends RowData> {
  rows: readonly T[];
  columns: readonly VColumn<T>[];
  rowKey: (row: T) => string;
  label: string;
  /** Estimated row height in px, before measuring. */
  rowHeight?: number;
  initialSort?: SortingState;
  /** Content under a row when it is expanded; rows without it render alone. */
  expanded?: (row: T) => ReactNode | null;
  rowClass?: (row: T) => string | undefined;
  empty?: ReactNode;
  /** Below this many rows every row renders; above it rows outside the view are skipped. */
  virtualizeAbove?: number;
}

const features = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns: { alphanumeric: sortFn_alphanumeric, basic: sortFn_basic },
});

/** The page scroller the table sits in: the shell's content panel, else the document. */
function scrollParent(node: HTMLElement | null): HTMLElement | null {
  let at = node?.parentElement ?? null;
  while (at) {
    const style = getComputedStyle(at);
    if (/(auto|scroll)/.test(style.overflowY) && at.scrollHeight >= at.clientHeight) return at;
    at = at.parentElement;
  }
  return (document.scrollingElement as HTMLElement | null) ?? null;
}

const FALLBACK_VIEW = { width: 1200, height: 900 };

/** Reports the scroller's size, or a screenful when the environment measures nothing (tests, a hidden tab). */
function observeRect(instance: Virtualizer<HTMLElement, Element>, cb: (rect: { width: number; height: number }) => void) {
  return observeElementRect(instance, (rect) => cb(rect.height > 0 ? rect : FALLBACK_VIEW));
}

const LEAD_MIN = 170;
const PHONE = 600;

const columnWidth = (column: { width?: number | string }, total: number): number =>
  typeof column.width === "number" ? column.width : typeof column.width === "string" && column.width.endsWith("%") ? (parseFloat(column.width) / 100) * total : 0;

/**
 * The columns that fit `width`: every priority-0 column, then priority 1, 2 and 3 in turn
 * while the columns without a width keep at least 240px. A phone card shows priority 0 only.
 */
export function fitColumns<C extends { pri?: number; width?: number | string }>(columns: readonly C[], width: number): C[] {
  if (width <= PHONE) return columns.filter((column) => (column.pri ?? 0) === 0);
  let allowed = 0;
  for (const pri of [1, 2, 3]) {
    const set = columns.filter((column) => (column.pri ?? 0) <= pri);
    const flexible = set.filter((column) => column.width === undefined).length;
    const used = set.reduce((sum, column) => sum + columnWidth(column, width) + 24, 0);
    if (used + flexible * LEAD_MIN > width) break;
    allowed = pri;
  }
  return columns.filter((column) => (column.pri ?? 0) <= allowed);
}

/** A sortable table on TanStack Table whose rows render through TanStack Virtual once there are many. */
export function VirtualTable<T extends RowData>({
  rows,
  columns,
  rowKey,
  label,
  rowHeight = 48,
  initialSort = [],
  expanded,
  rowClass,
  empty,
  virtualizeAbove = 80,
}: VirtualTableProps<T>) {
  const [sorting, setSorting] = useState<SortingState>(initialSort);
  const byId = useMemo(() => new Map(columns.map((column) => [column.id, column])), [columns]);
  const first = rows[0];
  const defs = useMemo(
    () =>
      columns.map((column) => {
        const by = column.sortBy;
        return by
          ? {
              id: column.id,
              accessorFn: (row: T) => by(row) ?? -1,
              sortFn: (first !== undefined && typeof by(first) === "string" ? "alphanumeric" : "basic") as "alphanumeric" | "basic",
              sortDescFirst: column.descFirst ?? false,
              enableSorting: true,
            }
          : { id: column.id, accessorFn: () => "", enableSorting: false };
      }),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the sort kind follows the first row's value type, which stays put as rows change
    [columns, first === undefined],
  );
  const data = rows as T[];
  const table = useTable({
    features,
    columns: defs,
    data,
    state: { sorting },
    onSortingChange: setSorting,
    getRowId: (row: T) => rowKey(row),
  });
  const model = table.getRowModel().rows;
  const tableRef = useRef<HTMLTableElement>(null);
  const scroller = useRef<HTMLElement | null>(null);
  const [margin, setMargin] = useState(0);
  const virtual = model.length > virtualizeAbove;
  // a state ref: the table may first render its empty state, so the wrapper mounts later and must still be measured
  const [wrap, setWrap] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(FALLBACK_VIEW.width);
  useLayoutEffect(() => {
    const el = wrap;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(([entry]) => {
      const next = entry?.contentRect.width ?? 0;
      if (next > 0) setWidth(Math.round(next));
    });
    observer.observe(el);
    const now = Math.round(el.getBoundingClientRect().width);
    if (now > 0) setWidth(now);
    return () => observer.disconnect();
  }, [wrap]);
  const shown = useMemo(() => fitColumns(columns, width), [columns, width]);

  const measure = useRef(() => {
    const el = scroller.current;
    const element = tableRef.current;
    if (!el || !element) return;
    const top = element.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop + (element.tHead?.offsetHeight ?? 0);
    setMargin((old) => (Math.abs(old - top) > 1 ? top : old));
  });
  useLayoutEffect(() => {
    scroller.current = scrollParent(tableRef.current);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => measure.current());
    if (observer && scroller.current) observer.observe(scroller.current.firstElementChild ?? scroller.current);
    return () => observer?.disconnect();
  }, []);
  useLayoutEffect(() => measure.current());

  // oxlint-disable-next-line react/incompatible-library -- the virtualizer's functions are used in this render only
  const virtualizer = useVirtualizer({
    count: virtual ? model.length : 0,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowHeight,
    overscan: 8,
    scrollMargin: margin,
    getItemKey: (index) => model[index]?.id ?? index,
    observeElementRect: observeRect,
    // an element that measures nothing (not laid out yet, or no layout engine) keeps its estimate
    measureElement: (element, entry, instance) => measureElement(element, entry, instance) || rowHeight,
    initialRect: FALLBACK_VIEW,
  });

  if (rows.length === 0 && empty) return <>{empty}</>;

  const items = virtual ? virtualizer.getVirtualItems() : model.map((_, index) => ({ index, start: 0, end: 0, key: index }));
  const before = virtual && items.length ? (items[0]?.start ?? 0) - margin : 0;
  const after = virtual && items.length ? virtualizer.getTotalSize() - ((items[items.length - 1]?.end ?? 0) - margin) : 0;

  return (
    <div className="pve-vt" ref={setWrap}>
      {/* keyed on its columns: WebKit keeps a fixed-layout table's old width when columns are removed, and it ran past the screen */}
      <table key={shown.map((column) => column.id).join(" ")} className="pve-table" ref={tableRef} aria-label={label} aria-rowcount={model.length + 1}>
        <thead>
          <tr aria-rowindex={1}>
            {table.getHeaderGroups()[0]?.headers.map((header) => {
              const column = byId.get(header.column.id);
              if (!column || !shown.includes(column)) return null;
              const sorted = header.column.getIsSorted();
              const sortable = header.column.getCanSort();
              return (
                <th
                  key={header.id}
                  scope="col"
                  style={{ width: column.width }}
                  className={cx(column.align === "right" && "pve-right", column.className)}
                  aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
                >
                  {sortable ? (
                    <button type="button" className="pve-sort" onClick={header.column.getToggleSortingHandler()}>
                      {column.header}
                      <span className="pve-sort__mark" aria-hidden="true">
                        {sorted === "asc" ? "↑" : sorted === "desc" ? "↓" : ""}
                      </span>
                    </button>
                  ) : (
                    column.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        {before > 0 ? (
          <tbody aria-hidden="true" className="pve-spacer">
            <tr>
              <td colSpan={shown.length} style={{ height: before }} />
            </tr>
          </tbody>
        ) : null}
        {items.map((item) => {
          const row = model[item.index];
          if (!row) return null;
          const original = row.original as T;
          const more = expanded?.(original) ?? null;
          return (
            <tbody key={row.id} data-index={item.index} ref={virtual ? virtualizer.measureElement : undefined} className={cx("pve-row", more !== null && "pve-row--open", rowClass?.(original))}>
              <tr aria-rowindex={item.index + 2}>
                {shown.map((column) => {
                  const labelText = column.label === undefined ? column.header : column.label;
                  return (
                    <td
                      key={column.id}
                      className={cx(column.align === "right" && "pve-right", column.wide && "pve-cell--wide", column.className)}
                      data-label={labelText || undefined}
                    >
                      {column.cell(original)}
                    </td>
                  );
                })}
              </tr>
              {more !== null ? (
                <tr className="pve-row__more">
                  <td colSpan={shown.length}>{more}</td>
                </tr>
              ) : null}
            </tbody>
          );
        })}
        {after > 0 ? (
          <tbody aria-hidden="true" className="pve-spacer">
            <tr>
              <td colSpan={shown.length} style={{ height: after }} />
            </tr>
          </tbody>
        ) : null}
      </table>
    </div>
  );
}
