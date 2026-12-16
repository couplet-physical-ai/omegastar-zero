// A vertical list of choices with groups, icons, hints and an active row. Used by the slash menu, suggestions
// (the editor keeps focus; `active` is controlled) and focusable menus (block menu, pickers: `focusable`).
import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from "react";
import { step, type MenuEntry } from "./menuStep";

export { step, type MenuEntry };

export interface MenuListProps {
  items: MenuEntry[];
  active: number;
  onActive(i: number): void;
  onPick(item: MenuEntry, i: number): void;
  label: string;
  /** Focus moves into the list (arrow keys handled here); otherwise the editor drives `active`. */
  focusable?: boolean;
  empty?: ReactNode;
  className?: string;
  id?: string;
}

const NAV = new Map<string, (items: MenuEntry[], active: number) => number>([
  ["ArrowDown", (items, active) => step(items, active, 1)],
  ["ArrowUp", (items, active) => step(items, active, -1)],
  ["Home", (items) => step(items, -1, 1)],
  ["End", (items) => step(items, items.length, -1)],
]);
const PICK_KEYS = new Set(["Enter", " "]);

/** The group heading shown above each row: set on the first row of a group, null after. */
function groupHeads(items: MenuEntry[]): (string | null)[] {
  let lastGroup: string | undefined;
  return items.map((it) => {
    const head = it.group && it.group !== lastGroup ? it.group : null;
    lastGroup = it.group;
    return head;
  });
}

function rowRole(focusable: boolean | undefined, it: MenuEntry): string {
  if (!focusable) return "option";
  return it.checked === undefined ? "menuitem" : "menuitemradio";
}

function listRole(items: MenuEntry[], focusable: boolean | undefined): string | undefined {
  if (!items.length) return undefined;
  return focusable ? "menu" : "listbox";
}

interface MenuRowProps extends Pick<MenuListProps, "active" | "focusable" | "onActive" | "onPick"> {
  it: MenuEntry;
  i: number;
  head: string | null;
  base: string;
}

function MenuRow({ it, i, head, active, focusable, base, onActive, onPick }: MenuRowProps) {
  const isActive = i === active;
  return (
    <div role="presentation">
      {head ? <div className="os-menu-group" role="presentation">{head}</div> : null}
      <div
        id={`${base}-${i}`}
        data-index={i}
        role={rowRole(focusable, it)}
        aria-selected={focusable ? undefined : isActive}
        aria-checked={it.checked}
        aria-disabled={it.disabled || undefined}
        tabIndex={focusable ? (isActive ? 0 : -1) : undefined}
        className={`os-menu-item${isActive ? " is-active" : ""}${it.danger ? " is-danger" : ""}`}
        onMouseMove={() => !isActive && !it.disabled && onActive(i)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => !it.disabled && onPick(it, i)}
      >
        <MenuRowContent it={it} />
      </div>
    </div>
  );
}

function MenuRowContent({ it }: { it: MenuEntry }) {
  return (
    <>
      {it.icon ? <span className="os-menu-icon" aria-hidden="true">{it.icon}</span> : null}
      <span className="os-menu-text">
        <span className="os-menu-label">{it.label}</span>
        {it.detail ? <span className="os-menu-detail">{it.detail}</span> : null}
      </span>
      {it.hint ? <span className="os-menu-hint">{it.hint}</span> : null}
    </>
  );
}

export function MenuList({ items, active, onActive, onPick, label, focusable, empty, className, id }: MenuListProps) {
  const list = useRef<HTMLDivElement>(null);
  const uid = useId();
  const base = id ?? `os-menu-${uid}`;
  useEffect(() => {
    const el = list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
    if (focusable) el?.focus({ preventScroll: true });
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- listed on purpose to re-run when they change
  }, [active, focusable, items]);
  const onKey = (e: KeyboardEvent) => {
    if (!focusable) return;
    const nav = NAV.get(e.key);
    if (nav) {
      e.preventDefault();
      onActive(nav(items, active));
      return;
    }
    if (!PICK_KEYS.has(e.key)) return;
    e.preventDefault();
    const it = items[active];
    if (it && !it.disabled) onPick(it, active);
  };
  const heads = groupHeads(items);
  return (
    <div
      ref={list}
      id={base}
      role={listRole(items, focusable)}
      aria-label={items.length ? label : undefined}
      aria-activedescendant={!focusable && items[active] ? `${base}-${active}` : undefined}
      className={`os-menu${className ? ` ${className}` : ""}`}
      onKeyDown={onKey}
    >
      {items.length === 0 ? <div className="os-menu-empty" role="status">{empty ?? "No matches"}</div> : null}
      {items.map((it, i) => (
        <MenuRow key={it.key} it={it} i={i} head={heads[i]!} active={active} focusable={focusable} base={base} onActive={onActive} onPick={onPick} />
      ))}
    </div>
  );
}
