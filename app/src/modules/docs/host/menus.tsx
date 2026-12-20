// A context menu at a point (the tree rows' and page actions' menus), ported from the Folio shell.
// Keyboard: focus starts on the first item; arrows, Home, End and a letter move; right arrow or Return opens a
// submenu, left arrow closes it; Escape closes and gives focus back.

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, BookOpen, ChevronLeft, ChevronRight, Copy, FileDown, Link, Pencil, Plus, RotateCcw, Search, Trash2, Wrench, X, type LucideIcon } from "lucide-react";

const ICONS: Record<string, LucideIcon> = { "book-open": BookOpen, copy: Copy, download: FileDown, link: Link, "move-right": ArrowRight, pencil: Pencil, plus: Plus, "rotate-ccw": RotateCcw, search: Search, trash: Trash2, wrench: Wrench, x: X };

function Icon({ name, size }: { name: string; size: number }) {
  const I = ICONS[name];
  return I ? <I size={size} aria-hidden /> : <span className="menu-noicon" aria-hidden />;
}

export interface MenuItem {
  label: string;
  icon?: string;
  keys?: string;
  danger?: boolean;
  disabled?: boolean;
  /** A colour dot instead of an icon (a space). */
  dot?: string;
  /** A quiet note on the right. */
  note?: string;
  run?(): void;
  /** A submenu. */
  items?: MenuEntry[];
}
export type MenuEntry = MenuItem | "sep" | { label: string; header: true };

const isItem = (e: MenuEntry): e is MenuItem => e !== "sep" && !("header" in e);

/**
 * A context menu, drawn in a portal on <body> so it never inherits the ink of the place it opened
 * from (the dark sidebar made the update pill's menu white on white). Keyboard: focus starts on the
 * first item; ↑ ↓ Home End and a letter move; → or Return opens a submenu, ← closes it; Escape
 * closes and gives focus back to whatever had it.
 */
export function Menu({ x, y, items, onClose, label }: { x: number; y: number; items: MenuEntry[]; onClose(): void; label?: string }) {
  const root = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(typeof document !== "undefined" ? document.activeElement : null);
  useEffect(() => {
    const close = (e: Event) => {
      if (e.type === "mousedown" && root.current?.contains(e.target as Node)) return;
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      onClose();
    };
    addEventListener("mousedown", close);
    addEventListener("keydown", close);
    addEventListener("blur", close);
    return () => {
      removeEventListener("mousedown", close);
      removeEventListener("keydown", close);
      removeEventListener("blur", close);
    };
  }, [onClose]);
  // Focus goes back where it was (the tab row, the pill) unless the click moved it elsewhere.
  useEffect(() => {
    const back = opener.current;
    return () => {
      const a = document.activeElement;
      // oxlint-disable-next-line react-hooks/exhaustive-deps -- dependencies chosen on purpose, as in the Folio source
      if (back instanceof HTMLElement && back.isConnected && (!a || a === document.body || root.current?.contains(a))) back.focus({ preventScroll: true });
    };
  }, []);
  const body = (
    <div ref={root} className="menu-root" data-os-popover="">
      {/* Phones dim the page under the menu sheet; a tap there only closes the menu (hidden elsewhere). */}
      <div className="menu-scrim" aria-hidden="true" onClick={onClose} />
      <MenuList x={x} y={y} items={items} onClose={onClose} label={label} />
    </div>
  );
  return typeof document === "undefined" ? body : createPortal(body, document.body);
}

function MenuList({
  x, y, altX, items, onClose, onBack, label, autoFocus = true,
}: { x: number; y: number; altX?: number; items: MenuEntry[]; onClose(): void; onBack?(): void; label?: string; autoFocus?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [sub, setSub] = useState<{ index: number; x: number; y: number; left: number; focus: boolean } | null>(null);
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    // A submenu that would run off the right edge opens to the left of its parent instead.
    const nx = altX !== undefined && x + r.width > innerWidth - 8 ? altX - r.width - 2 : Math.min(x, innerWidth - r.width - 8);
    setPos({ x: Math.max(8, nx), y: Math.max(8, Math.min(y, innerHeight - r.height - 8)) });
    // oxlint-disable-next-line react/immutability -- mutates a value held for the component's lifetime on purpose, as in the Folio source
    if (autoFocus) first()?.focus({ preventScroll: true });
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [x, y, autoFocus]); // eslint-disable-line react-hooks/exhaustive-deps
  const buttons = () => [...(ref.current?.querySelectorAll<HTMLButtonElement>(":scope > .menu-item:not(:disabled)") ?? [])];
  const first = () => buttons()[0];
  const openSub = (index: number, el: HTMLElement, focus: boolean) => {
    const r = el.getBoundingClientRect();
    setSub({ index, x: r.right + 2, y: r.top - 5, left: r.left, focus });
  };
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.target instanceof Node && !ref.current?.contains(e.target)) return;
    const list = buttons();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    const go = (n: number) => list[(n + list.length) % list.length]?.focus();
    const k = e.key;
    if (k === "ArrowDown") go(i + 1);
    else if (k === "ArrowUp") go(i < 0 ? list.length - 1 : i - 1);
    else if (k === "Home") go(0);
    else if (k === "End") go(list.length - 1);
    else if (k === "ArrowRight" || ((k === "Enter" || k === " ") && list[i]?.dataset.sub)) {
      const el = list[i];
      if (!el?.dataset.sub) return;
      openSub(Number(el.dataset.index), el, true);
    } else if (k === "ArrowLeft" && onBack) onBack();
    else if (k === "Tab") onClose();
    else if (k.length === 1 && /\S/.test(k) && !e.metaKey && !e.ctrlKey) {
      const from = i + 1;
      const hit = [...list.slice(from), ...list.slice(0, from)].find((b) => (b.textContent ?? "").trim().toLowerCase().startsWith(k.toLowerCase()));
      hit?.focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const subItem = sub ? items[sub.index] : null;
  return (
    <>
      <div className={`menu${onBack ? " sub" : ""}`} ref={ref} style={{ left: pos.x, top: pos.y }} role="menu" aria-label={label} onKeyDown={onKey}>
        {/* On a phone a submenu opens as a sheet over its parent: this row goes back to it (hidden elsewhere). */}
        {onBack && (
          <button type="button" role="menuitem" className="menu-back" tabIndex={-1} onClick={onBack}>
            <ChevronLeft size={14} aria-hidden />
            <span className="menu-text">Back</span>
          </button>
        )}
        {items.map((it, i) =>
          it === "sep" ? (
            <div key={i} className="menu-sep" role="separator" />
          ) : "header" in it ? (
            <div key={i} className="menu-label" role="presentation">{it.label}</div>
          ) : (
            <button
              key={i}
              type="button"
              role="menuitem"
              tabIndex={-1}
              disabled={it.disabled}
              data-index={i}
              data-sub={it.items ? "1" : undefined}
              aria-haspopup={it.items ? "menu" : undefined}
              aria-expanded={it.items ? sub?.index === i : undefined}
              className={`menu-item${it.danger ? " danger" : ""}${sub?.index === i ? " open" : ""}`}
              onMouseEnter={(e) => {
                if (it.items) openSub(i, e.currentTarget, false);
                else if (sub) setSub(null);
                e.currentTarget.focus({ preventScroll: true });
              }}
              onClick={(e) => {
                if (it.items) return openSub(i, e.currentTarget, true);
                onClose();
                it.run?.();
              }}
            >
              {it.dot ? <span className="menu-dot" style={{ background: it.dot }} aria-hidden /> : it.icon ? <Icon name={it.icon} size={14} /> : <span className="menu-noicon" aria-hidden />}
              <span className="menu-text">{it.label}</span>
              {it.note && <span className="menu-note">{it.note}</span>}
              {it.keys && <span className="k">{it.keys}</span>}
              {it.items && <ChevronRight size={13} className="menu-caret" aria-hidden />}
            </button>
          ),
        )}
      </div>
      {sub && subItem && isItem(subItem) && subItem.items && (
        <MenuList
          x={sub.x}
          y={sub.y}
          altX={sub.left}
          items={subItem.items}
          autoFocus={sub.focus}
          label={subItem.label}
          onClose={onClose}
          onBack={() => {
            const at = sub.index;
            setSub(null);
            ref.current?.querySelector<HTMLButtonElement>(`[data-index="${at}"]`)?.focus();
          }}
        />
      )}
    </>
  );
}

// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
