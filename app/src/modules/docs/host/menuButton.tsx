// MenuButton: a button that opens a short list of choices (WAI-ARIA menu button). Arrow keys, Home/End and
// typing a letter move; Enter picks; Escape or picking returns focus to the button; Tab or a click outside
// closes. Drawn on document.body so cards with overflow or container queries never clip it.

import { Check } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export interface MenuItemDef {
  key: string;
  label: ReactNode;
  onSelect(): void;
  /** Set (true or false) on every item of a single-choice list: they become `menuitemradio` with a check. */
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
  /** Muted words after the label ("opens tomorrow", a shortcut). */
  hint?: ReactNode;
  /** A divider above this item. */
  separator?: boolean;
}

export interface MenuButtonProps {
  /** The button's accessible name ("Status: In progress", "More actions"); also the menu's, unless `menuLabel`. */
  label: string;
  /** What the button shows (defaults to `label`). */
  button?: ReactNode;
  items: MenuItemDef[];
  /** Class of the button (default "btn"); the menu keeps its own `h-menu-*` classes. */
  buttonClass?: string;
  menuLabel?: string;
  disabled?: boolean;
  /** Which edge of the button the menu lines up with. */
  align?: "start" | "end";
  title?: string;
  className?: string;
  onOpenChange?(open: boolean): void;
}

type Start = "selected" | "first" | "last";
const ITEMS = '[role^="menuitem"]:not([aria-disabled="true"])';

/** A button with a menu of choices; nothing is chosen on focus, only on Enter / click. */
export function MenuButton({ label, button, items, buttonClass = "btn", menuLabel, disabled, align = "start", title, className, onOpenChange }: MenuButtonProps) {
  const [open, setOpenState] = useState(false);
  const isOpen = useRef(false);
  const start = useRef<Start>("selected");
  const wrap = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();
  const setOpen = useCallback((o: boolean) => {
    if (isOpen.current === o) return;
    isOpen.current = o;
    setOpenState(o);
    onOpenChange?.(o);
  }, [onOpenChange]);
  const shut = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) btn.current?.focus();
  }, [setOpen]);
  useOutsideClose(open, wrap, list, shut);
  const all = () => [...(list.current?.querySelectorAll<HTMLElement>(ITEMS) ?? [])];
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const go = (el: HTMLElement | undefined) => el?.focus({ preventScroll: true });
  useEffect(() => {
    if (!open) return;
    const els = all();
    const picked = els.find((b) => b.getAttribute("aria-checked") === "true");
    go(start.current === "last" ? els[els.length - 1] : start.current === "selected" ? picked ?? els[0] : els[0]);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [open]);
  const onButtonKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    start.current = e.key === "ArrowUp" ? "last" : "selected";
    setOpen(true);
  };
  const onMenuKey = (e: KeyboardEvent) => {
    const els = all();
    const at = els.indexOf(document.activeElement as HTMLElement);
    const n = els.length;
    // Keys the menu handles stay in it (a dialog's Escape or a table's arrows shouldn't see them).
    if (["Escape", "ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      shut(true);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      go(els[(at + (e.key === "ArrowDown" ? 1 : n - 1) + (at < 0 && e.key === "ArrowUp" ? 1 : 0)) % n]);
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      go(e.key === "Home" ? els[0] : els[n - 1]);
    } else if (e.key === "Tab") {
      // Focus the button first, so the browser's own Tab moves on from it.
      shut(true);
    } else if (e.key.length === 1 && /\S/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const k = e.key.toLowerCase();
      const next = [...els.slice(at + 1), ...els.slice(0, at + 1)].find((el) => (el.textContent ?? "").trim().toLowerCase().startsWith(k));
      // oxlint-disable-next-line eslint/no-unused-expressions -- an expression kept for its side effect, as in the Folio source
      if (next) (e.preventDefault(), go(next));
    }
  };
  const pick = (it: MenuItemDef) => {
    if (it.disabled) return;
    shut(true);
    it.onSelect();
  };
  return (
    <span className={cx("h-menu", className)} ref={wrap}>
      <button
        ref={btn} type="button" className={buttonClass} aria-label={label} title={title} aria-haspopup="menu" aria-expanded={open}
        aria-controls={open ? id : undefined} disabled={disabled}
        onClick={() => {
          start.current = "selected";
          setOpen(!open);
        }}
        onKeyDown={onButtonKey}
      >
        {button ?? label}
      </button>
      {open && (
        <MenuList id={id} anchor={btn} list={list} label={menuLabel ?? label} align={align} onKeyDown={onMenuKey} onScrim={() => shut(true)}>
          {items.map((it) => <Item key={it.key} it={it} radio={items.some((x) => x.checked !== undefined)} onPick={pick} />)}
        </MenuList>
      )}
    </span>
  );
}

function Item({ it, radio, onPick }: { it: MenuItemDef; radio: boolean; onPick(it: MenuItemDef): void }) {
  return (
    <>
      {it.separator && <li role="separator" className="h-menu-sep" />}
      <li role="none">
        <button
          type="button" tabIndex={-1} role={radio ? "menuitemradio" : "menuitem"} aria-checked={radio ? !!it.checked : undefined}
          aria-disabled={it.disabled || undefined} className={cx("h-menu-item", it.danger && "danger")} onClick={() => onPick(it)}
        >
          {radio && <span className="h-menu-check" aria-hidden>{it.checked && <Check size={13} />}</span>}
          {it.icon && <span className="h-menu-icon" aria-hidden>{it.icon}</span>}
          <span className="h-menu-label">{it.label}</span>
          {it.hint && <span className="h-menu-hint">{it.hint}</span>}
        </button>
      </li>
    </>
  );
}

interface ListProps {
  id: string;
  anchor: React.RefObject<HTMLButtonElement | null>;
  list: React.RefObject<HTMLUListElement | null>;
  label: string;
  align: "start" | "end";
  onKeyDown(e: KeyboardEvent): void;
  /** A tap on the phone's scrim. */
  onScrim(): void;
  children: ReactNode;
}

/** The menu itself, fixed under (or above, when there's no room) its button, kept in view. */
function MenuList({ id, anchor, list, label, align, onKeyDown, onScrim, children }: ListProps) {
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight?: number }>({ left: -9999, top: -9999 });
  const place = useCallback(() => {
    const a = anchor.current?.getBoundingClientRect();
    const m = list.current;
    if (!a || !m) return;
    const w = m.offsetWidth;
    const h = m.scrollHeight;
    const below = innerHeight - a.bottom - 8;
    const above = a.top - 8;
    const up = h > below && above > below;
    const room = Math.max(120, (up ? above : below) - 4);
    const left = Math.max(8, Math.min(align === "end" ? a.right - w : a.left, innerWidth - w - 8));
    setPos({ left, top: up ? Math.max(8, a.top - 4 - Math.min(h, room)) : a.bottom + 4, maxHeight: h > room ? room : undefined });
  }, [anchor, list, align]);
  useLayoutEffect(place, [place]);
  useEffect(() => {
    let raf = 0;
    const again = (e: Event) => {
      if (e.type === "scroll" && list.current?.contains(e.target as Node)) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(place);
    };
    addEventListener("resize", again);
    addEventListener("scroll", again, true);
    return () => {
      cancelAnimationFrame(raf);
      removeEventListener("resize", again);
      removeEventListener("scroll", again, true);
    };
  }, [place, list]);
  return createPortal(
    <>
      {/* Phones dim the page under the menu sheet; a tap there only closes the menu (hidden elsewhere). */}
      <div className="h-menu-scrim" aria-hidden="true" onClick={onScrim} />
      <ul ref={list} id={id} role="menu" aria-label={label} className="h-menu-list" style={pos} onKeyDown={onKeyDown}>
        {children}
      </ul>
    </>,
    document.body,
  );
}

/** A press outside the button and its menu closes the menu (focus stays where the press put it). */
function useOutsideClose(open: boolean, wrap: React.RefObject<HTMLElement | null>, list: React.RefObject<HTMLElement | null>, shut: (refocus: boolean) => void) {
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent | MouseEvent) => {
      const t = e.target as Node;
      if (wrap.current?.contains(t) || list.current?.contains(t)) return;
      // The phone's scrim closes the menu on its click, so the tap never lands on what is under it.
      if (t instanceof Element && t.classList.contains("h-menu-scrim")) return;
      shut(false);
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("mousedown", down, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("mousedown", down, true);
    };
  }, [open, wrap, list, shut]);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
