import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { cx } from "./controls";
import { Icon } from "./Icon";
import { Menu } from "./overlays";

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
  /** On a phone each row stacks as a card (`cards`, the default) or keeps its columns with wrapped cells (`scroll`). */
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
  /** The label as plain text, for the More menu; default: `label` when it is text, else the text it renders. */
  text?: string;
}

export interface TabsProps {
  tabs: readonly Tab[];
  value: string;
  onChange: (id: string) => void;
  label?: string;
  className?: string;
}

/** Which tabs a strip shows and which go under its More menu. */
/** Widths are fractional; a strip sized by its own tabs must not drop the last one over rounding. */
const FIT_SLACK = 0.5;

export interface TabSplit {
  shown: number[];
  hidden: number[];
}

/**
 * Splits a tab strip that is `available` px wide. Every tab shows when all fit. Otherwise the first tabs that fit
 * beside the More button (`more` px) show, in order, the active tab always among them, and the rest go under More.
 */
export function splitTabs(widths: readonly number[], available: number, more: number, active: number, gap = 0): TabSplit {
  const all = widths.map((_, index) => index);
  const total = widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, widths.length - 1);
  // Half a pixel of slack: measured widths are fractional, and a strip sized to its own tabs measures their sum.
  if (total <= available + FIT_SLACK) return { shown: all, hidden: [] };
  const budget = available - more - gap + FIT_SLACK;
  const shown: number[] = [];
  let used = 0;
  for (const index of all) {
    const next = used + (shown.length ? gap : 0) + (widths[index] ?? 0);
    if (next > budget) break;
    shown.push(index);
    used = next;
  }
  if (active >= 0 && active < widths.length && !shown.includes(active)) {
    const room = () => used + (shown.length ? gap : 0) + (widths[active] ?? 0);
    while (shown.length && room() > budget) {
      const dropped = shown.pop() ?? 0;
      used -= (widths[dropped] ?? 0) + (shown.length ? gap : 0);
    }
    shown.push(active);
    shown.sort((a, b) => a - b);
  }
  return { shown, hidden: all.filter((index) => !shown.includes(index)) };
}

/** A tab's label as text: `text`, else the label itself when it is text, else what it renders (`rendered`). */
export const tabText = (tab: Tab, rendered?: string): string =>
  tab.text ?? (typeof tab.label === "string" || typeof tab.label === "number" ? String(tab.label) : rendered?.trim() || tab.id);

/**
 * A tab strip; arrow keys move between tabs. Render the active panel yourself below it.
 * It never scrolls sideways. When the tabs do not fit, the ones that do show, the active one always.
 * The rest open from a trailing More menu, a bottom sheet on phones.
 * Widths come from a hidden copy of the tabs, measured with ResizeObserver.
 */
export function Tabs({ tabs, value, onChange, label, className }: TabsProps) {
  const strip = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState<TabSplit | null>(null);
  const [texts, setTexts] = useState<readonly string[]>([]);
  const focusNext = useRef<string | null>(null);
  const active = tabs.findIndex((tab) => tab.id === value);
  const ids = tabs.map((tab) => tab.id).join("\n");

  // Measures the copy and the strip, then splits; runs again whenever either changes size.
  const fit = useCallback(() => {
    const box = strip.current;
    const copy = measure.current;
    if (!box || !copy) return;
    const marks = [...copy.children] as HTMLElement[];
    // The copy renders after a change of tabs; until then its marks belong to the old ones.
    if (marks.length - 1 !== (ids ? ids.split("\n").length : 0)) return;
    const widths = marks.slice(0, -1).map((mark) => mark.getBoundingClientRect().width);
    const more = marks.at(-1)?.getBoundingClientRect().width ?? 0;
    const style = getComputedStyle(box);
    // The fractional width (clientWidth rounds), less borders and padding.
    const edges = ["borderLeftWidth", "borderRightWidth", "paddingLeft", "paddingRight"] as const;
    const available = box.getBoundingClientRect().width - edges.reduce((sum, edge) => sum + (Number.parseFloat(style[edge]) || 0), 0);
    const gap = Number.parseFloat(getComputedStyle(copy).columnGap) || 0;
    const next = available > 0 ? splitTabs(widths, available, more, active, gap) : null;
    setSplit((was) => (was && next && String(was.shown) === String(next.shown) ? was : next));
    const rendered = marks.slice(0, -1).map((mark) => mark.textContent ?? "");
    setTexts((was) => (was.join("\n") === rendered.join("\n") ? was : rendered));
  }, [active, ids]);

  useLayoutEffect(() => {
    fit();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => fit());
    if (strip.current) observer.observe(strip.current);
    if (measure.current) observer.observe(measure.current);
    return () => observer.disconnect();
  }, [fit]);

  // A tab picked with the arrow keys may have been under More: focus it once the strip shows it.
  useEffect(() => {
    if (!focusNext.current) return;
    const tab = list.current?.querySelector<HTMLButtonElement>(`[data-tab="${CSS.escape(focusNext.current)}"]`);
    if (!tab) return;
    focusNext.current = null;
    tab.focus();
  });

  const shown = split ? split.shown.map((index) => tabs[index]).filter((tab): tab is Tab => Boolean(tab)) : tabs;
  const hidden = split ? split.hidden.map((index) => ({ tab: tabs[index], index })).filter((entry): entry is { tab: Tab; index: number } => Boolean(entry.tab)) : [];
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = tabs[(active + step + tabs.length) % tabs.length];
    if (!next) return;
    event.preventDefault();
    focusNext.current = next.id;
    onChange(next.id);
  };
  return (
    <div className={cx("ui-tabs", className)} ref={strip}>
      <div className="ui-tabs__list" role="tablist" aria-label={label} ref={list} onKeyDown={onKeyDown}>
        {shown.map((tab, place) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            data-tab={tab.id}
            className="ui-tab"
            aria-selected={tab.id === value}
            // With no tab selected (a page none of them opens), the first one still takes Tab.
            tabIndex={tab.id === value || (active < 0 && place === 0) ? 0 : -1}
            onClick={() => onChange(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {hidden.length ? (
        <Menu
          placement="down-end"
          items={hidden.map(({ tab, index }) => ({ label: tabText(tab, texts[index]), onSelect: () => onChange(tab.id) }))}
          renderTrigger={(props) => (
            <button type="button" className="ui-tab ui-tabs__more" {...props}>
              More
              <span className="ui-visually-hidden"> tabs</span>
              <Icon name="chevronDown" size={14} />
            </button>
          )}
        />
      ) : null}
      <div className="ui-tabs__measure" aria-hidden="true">
        <div className="ui-tabs__measure-row" ref={measure}>
          {tabs.map((tab) => (
            <span key={tab.id} className="ui-tab">
              {tab.label}
            </span>
          ))}
          <span className="ui-tab ui-tabs__more">
            More
            <Icon name="chevronDown" size={14} />
          </span>
        </div>
      </div>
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
