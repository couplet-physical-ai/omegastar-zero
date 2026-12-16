import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";

import { cx } from "../../ui";

export interface ErpColumn<T> {
  key: string;
  header: string;
  render: (row: T) => ReactNode;
  align?: "left" | "right";
  /** Ids, numbers and codes in mono. */
  mono?: boolean;
  /** Left out of the phone card, where the title already says it. */
  phoneHidden?: boolean;
}

export interface ErpTableProps<T> {
  columns: readonly ErpColumn<T>[];
  rows: readonly T[];
  rowKey: (row: T) => string;
  label: string;
  /** Opens a row: a click, Enter or Space. Without it the rows are plain and not focusable. */
  onOpen?: (row: T) => void;
  /** The row whose detail is open. */
  selected?: string | null;
  foot?: ReactNode;
}

/** The row element of `key` inside `root`, for giving focus back after a panel closes. */
export function rowElement(root: ParentNode | null | undefined, key: string): HTMLElement | null {
  return root?.querySelector<HTMLElement>(`tr[data-row-key="${CSS.escape(key)}"]`) ?? null;
}

/**
 * A table with one tab stop: Tab enters at the open or last focused row, the arrow keys, Home and End move
 * between rows, and Enter or Space opens one. Narrow containers lay each row out as a card.
 */
export function ErpTable<T>({ columns, rows, rowKey, label, onOpen, selected, foot }: ErpTableProps<T>) {
  const body = useRef<HTMLTableSectionElement>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const keys = rows.map(rowKey);
  const stop = [focused, selected ?? null].find((key) => key !== null && keys.includes(key)) ?? keys[0] ?? null;

  const move = (event: KeyboardEvent<HTMLTableSectionElement>) => {
    if (!onOpen) return;
    const target = (event.target as HTMLElement).closest<HTMLElement>("tr[data-row-key]");
    if (!target || target !== event.target) return;
    const at = keys.indexOf(target.dataset.rowKey ?? "");
    let next = -1;
    if (event.key === "ArrowDown") next = Math.min(keys.length - 1, at + 1);
    else if (event.key === "ArrowUp") next = Math.max(0, at - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = keys.length - 1;
    else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const row = rows[at];
      if (row !== undefined) onOpen(row);
      return;
    }
    if (next < 0) return;
    event.preventDefault();
    const key = keys[next];
    if (key === undefined) return;
    setFocused(key);
    rowElement(body.current, key)?.focus();
  };

  return (
    <div className="erp-table-wrap">
      <table className="erp-table" aria-label={label}>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key} scope="col" className={cx(column.align === "right" && "erp-right")}>
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody ref={body} onKeyDown={move}>
          {rows.map((row) => {
            const key = rowKey(row);
            return (
              <tr
                key={key}
                data-row-key={key}
                className={cx(onOpen && "erp-row--open", key === selected && "erp-row--selected")}
                tabIndex={onOpen ? (key === stop ? 0 : -1) : undefined}
                aria-current={key === selected ? "true" : undefined}
                onFocus={(event) => {
                  if (event.target === event.currentTarget) setFocused(key);
                }}
                onClick={onOpen ? () => onOpen(row) : undefined}
              >
                {columns.map((column, index) => (
                  <td
                    key={column.key}
                    data-label={index === 0 ? undefined : column.header}
                    className={cx(
                      index === 0 && "erp-cell--lead",
                      column.align === "right" && "erp-right",
                      column.mono && "erp-mono",
                      column.phoneHidden && "erp-cell--phone-hidden",
                    )}
                  >
                    {column.render(row)}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
        {foot ? <tfoot>{foot}</tfoot> : null}
      </table>
    </div>
  );
}
