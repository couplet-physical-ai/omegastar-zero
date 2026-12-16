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
import { observeElementRect, useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";

import { cx } from "../../ui";

export interface VColumn<T> {
  id: string;
  header: string;
  cell: (row: T) => ReactNode;
  /** The value rows sort by; columns without one do not sort. */
  sort?: (row: T) => number | string;
  /** Sort the largest first on the first click, as for usage. */
  descFirst?: boolean;
  width?: number | string;
  align?: "right";
  /** 0 always shows; 1 hides under 980px of table width, 2 under 1180px, 3 under 1320px. */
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
  const defs = useMemo(
    () =>
      columns.map((column) =>
        column.sort
          ? {
              id: column.id,
              accessorFn: (row: T) => column.sort?.(row) ?? "",
              sortFn: "alphanumeric" as const,
              sortDescFirst: column.descFirst ?? false,
              enableSorting: true,
            }
          : { id: column.id, accessorFn: () => "", enableSorting: false },
      ),
    [columns],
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

  const measure = useRef(() => {
    const el = scroller.current;
    const table = tableRef.current;
    if (!el || !table) return;
    const top = table.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop + (table.tHead?.offsetHeight ?? 0);
    setMargin((old) => (Math.abs(old - top) > 1 ? top : old));
  });
  useLayoutEffect(() => {
    scroller.current = scrollParent(tableRef.current);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => measure.current());
    if (observer && scroller.current) observer.observe(scroller.current.firstElementChild ?? scroller.current);
    return () => observer?.disconnect();
  }, []);
  useLayoutEffect(() => measure.current());

  const virtualizer = useVirtualizer({
    count: virtual ? model.length : 0,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowHeight,
    overscan: 8,
    scrollMargin: margin,
    getItemKey: (index) => model[index]?.id ?? index,
    observeElementRect: observeRect,
    initialRect: FALLBACK_VIEW,
  });

  if (rows.length === 0 && empty) return <>{empty}</>;

  const items = virtual ? virtualizer.getVirtualItems() : model.map((_, index) => ({ index, start: 0, end: 0, key: index }));
  const before = virtual && items.length ? (items[0]?.start ?? 0) - margin : 0;
  const after = virtual && items.length ? virtualizer.getTotalSize() - ((items[items.length - 1]?.end ?? 0) - margin) : 0;

  return (
    <div className="pve-vt">
      <table className="pve-table" ref={tableRef} aria-label={label} aria-rowcount={model.length + 1}>
        <thead>
          <tr aria-rowindex={1}>
            {table.getHeaderGroups()[0]?.headers.map((header) => {
              const column = byId.get(header.column.id);
              if (!column) return null;
              const sorted = header.column.getIsSorted();
              const sortable = header.column.getCanSort();
              return (
                <th
                  key={header.id}
                  scope="col"
                  style={{ width: column.width }}
                  className={cx(`pve-pri-${column.pri ?? 0}`, column.align === "right" && "pve-right", column.className)}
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
              <td colSpan={columns.length} style={{ height: before }} />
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
                {columns.map((column) => {
                  const labelText = column.label === undefined ? column.header : column.label;
                  return (
                    <td
                      key={column.id}
                      className={cx(`pve-pri-${column.pri ?? 0}`, column.align === "right" && "pve-right", column.wide && "pve-cell--wide", column.className)}
                      data-label={labelText || undefined}
                    >
                      {column.cell(original)}
                    </td>
                  );
                })}
              </tr>
              {more !== null ? (
                <tr className="pve-row__more">
                  <td colSpan={columns.length}>{more}</td>
                </tr>
              ) : null}
            </tbody>
          );
        })}
        {after > 0 ? (
          <tbody aria-hidden="true" className="pve-spacer">
            <tr>
              <td colSpan={columns.length} style={{ height: after }} />
            </tr>
          </tbody>
        ) : null}
      </table>
    </div>
  );
}
