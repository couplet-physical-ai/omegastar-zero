// A toolbar button that opens a popover (menus, pickers), and a focusable pick-list on top of `ui/MenuList`.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { Placement } from "@floating-ui/dom";
import { ChevronDown } from "lucide-react";
import { MenuList, step, type MenuEntry } from "../../../../ui/MenuList";
import { Popover } from "../../../../ui/Popover";
import { focusWhenShown } from "./focus";
import { tipProps } from "./tips";

export interface MenuButtonProps {
  label: string;
  /** Accessible name when the face shows text (it must contain that text); the tip stays `label`. */
  name?: string;
  shortcutId?: string;
  open: boolean;
  onOpen(open: boolean): void;
  /** The button face (icon, current value); a chevron follows unless `chevron` is false. */
  face: ReactNode;
  children: ReactNode;
  className?: string;
  popClass?: string;
  placement?: Placement;
  chevron?: boolean;
  disabled?: boolean;
  /** Roving tab index (toolbar). */
  tabIndex?: number;
}

export function MenuButton(p: MenuButtonProps) {
  const btn = useRef<HTMLButtonElement>(null);
  const close = (reason: "escape" | "outside") => {
    p.onOpen(false);
    if (reason === "escape") btn.current?.focus();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" || p.open) return;
    e.preventDefault();
    p.onOpen(true);
  };
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`os-ib os-fmt-mb${p.className ? ` ${p.className}` : ""}`}
        data-tb-item=""
        aria-haspopup="true"
        aria-expanded={p.open}
        disabled={p.disabled}
        tabIndex={p.tabIndex}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => p.onOpen(!p.open)}
        onKeyDown={onKey}
        {...tipProps(p.label, p.shortcutId)}
        {...(p.name ? { "aria-label": p.name } : {})}
      >
        {p.face}
        {p.chevron === false ? null : <ChevronDown className="os-fmt-chev" size={12} strokeWidth={2} aria-hidden="true" />}
      </button>
      {/* oxlint-disable-next-line react/refs -- the anchor element is mounted before this opens */}
      <Popover open={p.open} anchor={btn.current} placement={p.placement ?? "bottom-start"} onClose={close} inside={[btn.current]} className={`os-fmt-layer${p.popClass ? ` ${p.popClass}` : ""}`} fitHeight>
        {p.children}
      </Popover>
    </>
  );
}

export interface PickItem extends MenuEntry {
  run(): void;
}

/** A focusable menu: arrows move, Enter picks, Esc (the popover) closes. */
export function PickMenu({ items, label, initial = 0 }: { items: PickItem[]; label: string; initial?: number }) {
  const first = items[initial] && !items[initial].disabled ? initial : step(items, -1, 1);
  const [active, setActive] = useState(first);
  const box = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- runs once, on mount
  useEffect(() => focusWhenShown(() => box.current?.querySelector<HTMLElement>(`[data-index="${first}"]`)), []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div ref={box}>
      <MenuList items={items} active={active} onActive={setActive} onPick={(it) => (it as PickItem).run()} label={label} focusable />
    </div>
  );
}
