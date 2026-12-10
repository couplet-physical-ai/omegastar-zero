import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";

import { cx } from "./controls";

export interface Column<T> {
  key: string;
  header: ReactNode;
  render: (row: T) => ReactNode;
  width?: number | string;
  align?: "left" | "right";
  /** Label shown next to the value when a phone stacks the row as a card; defaults to a string `header`. */
  label?: string;
  /** On a phone card the cell sits at the start of the next cell's line, as a row's select box does. */
  compact?: boolean;
}

export interface TableProps<T> {
  columns: readonly Column<T>[];
  rows: readonly T[];
  rowKey: (row: T) => string;
  onRowClick?: (row: T) => void;
  empty?: ReactNode;
  /** Accessible name of the table. */
  label?: string;
  /** On a phone each row stacks as a card (`cards`, the default) or the table scrolls sideways (`scroll`). */
  phone?: "cards" | "scroll";
}

/** The label a phone shows beside a cell: the column's `label`, else its header when that is plain text. */
export const cellLabel = <T,>(column: Column<T>): string | undefined =>
  column.label ?? (typeof column.header === "string" ? column.header : undefined);

/** The card title on a phone: the first column that is not `compact`. */
export const leadColumn = <T,>(columns: readonly Column<T>[]): number => columns.findIndex((column) => !column.compact);

const cellClass = <T,>(column: Column<T>, lead: boolean): string | undefined =>
  cx(lead && "ui-cell--lead", column.compact && "ui-cell--compact", column.align === "right" && "ui-align-right") || undefined;

export function Table<T>({ columns, rows, rowKey, onRowClick, empty, label, phone = "cards" }: TableProps<T>) {
  if (rows.length === 0 && empty) return <>{empty}</>;
  const lead = leadColumn(columns);
  return (
    <div className="ui-table-wrap">
      <table className={cx("ui-table", phone === "cards" && "ui-table--cards")} aria-label={label}>
        <thead>
          <tr>
            {columns.map((column) => (
              <th
                key={column.key}
                scope="col"
                style={{ width: column.width }}
                className={column.align === "right" ? "ui-align-right" : undefined}
              >
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={rowKey(row)}
              className={onRowClick ? "ui-row--link" : undefined}
              tabIndex={onRowClick ? 0 : undefined}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
              onKeyDown={
                onRowClick
                  ? (event) => {
                      if (event.key === "Enter") onRowClick(row);
                    }
                  : undefined
              }
            >
              {columns.map((column, index) => (
                <td key={column.key} className={cellClass(column, index === lead)} data-label={cellLabel(column) || undefined}>
                  {column.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A panel: a raised surface with a hairline edge; an optional head carries a title and actions. */
export function Card({ title, actions, children, className }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx("ui-card", className)}>
      {title || actions ? (
        <div className="ui-card__head">
          {title ? <h2 className="ui-card__title">{title}</h2> : null}
          {actions}
        </div>
      ) : null}
      <div className="ui-card__body">{children}</div>
    </section>
  );
}

/** The header row of a group in a grouped list: a label, its count and an optional action. */
export function GroupHeader({ label, count, action }: { label: ReactNode; count?: number; action?: ReactNode }) {
  return (
    <div className="ui-group">
      <span>{label}</span>
      {count === undefined ? null : <span className="ui-group__count">{count}</span>}
      <span className="ui-group__spacer" />
      {action}
    </div>
  );
}

export function List({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <ul className="ui-list" aria-label={label}>
      {children}
    </ul>
  );
}

export interface ListItemProps {
  title: ReactNode;
  meta?: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
}

export function ListItem({ title, meta, leading, trailing }: ListItemProps) {
  return (
    <li className="ui-list-item">
      {leading}
      <div className="ui-list-item__main">
        <div className="ui-list-item__title">{title}</div>
        {meta ? <div className="ui-list-item__meta">{meta}</div> : null}
      </div>
      {trailing}
    </li>
  );
}

export interface Tab {
  id: string;
  label: ReactNode;
}

export interface TabsProps {
  tabs: readonly Tab[];
  value: string;
  onChange: (id: string) => void;
  label?: string;
}

/** A tab strip; arrow keys move between tabs. Render the active panel yourself below it. */
export function Tabs({ tabs, value, onChange, label }: TabsProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = ref.current;
    const tab = strip?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(value)}"]`);
    if (!strip || !tab || strip.scrollWidth <= strip.clientWidth) return;
    strip.scrollLeft = Math.max(0, tab.offsetLeft - (strip.clientWidth - tab.offsetWidth) / 2);
  }, [value]);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    const at = tabs.findIndex((tab) => tab.id === value);
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = tabs[(at + step + tabs.length) % tabs.length];
    if (!next) return;
    onChange(next.id);
    ref.current?.querySelector<HTMLButtonElement>(`[data-tab="${CSS.escape(next.id)}"]`)?.focus();
  };
  return (
    <div className="ui-tabs" role="tablist" aria-label={label} ref={ref} onKeyDown={onKeyDown}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          data-tab={tab.id}
          className="ui-tab"
          aria-selected={tab.id === value}
          tabIndex={tab.id === value ? 0 : -1}
          onClick={() => onChange(tab.id)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

export interface PageHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}

export function PageHeader({ title, description, actions }: PageHeaderProps) {
  return (
    <header className="ui-page-header">
      <div>
        <h1 className="ui-page-header__title">{title}</h1>
        {description ? <p className="ui-page-header__description">{description}</p> : null}
      </div>
      {actions ? <div className="ui-page-header__actions">{actions}</div> : null}
    </header>
  );
}

/** A row of controls above a list or table; put `<Toolbar.Spacer />` to push the rest right. */
export function Toolbar({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cx("ui-toolbar", className)} role="toolbar">
      {children}
    </div>
  );
}

Toolbar.Spacer = function ToolbarSpacer() {
  return <span className="ui-toolbar__spacer" />;
};
