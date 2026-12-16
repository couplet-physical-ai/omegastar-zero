// Small chrome pieces: an icon button with a label + shortcut tooltip, and a roving-focus toolbar row.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { computePosition, flip, offset, shift } from "@floating-ui/dom";
import { keyLabel } from "../../../ui/keys";

const TIP_DELAY = 450;

function Tip({ anchor, label, keys }: { anchor: HTMLElement; label: string; keys?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    if (!ref.current) return;
    void computePosition(anchor, ref.current, { strategy: "fixed", placement: "top", middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 })] }).then(({ x, y }) => setPos({ x, y }));
  }, [anchor]);
  return createPortal(
    <div ref={ref} className="os-tip" role="tooltip" style={{ position: "fixed", left: pos?.x ?? -9999, top: pos?.y ?? -9999, zIndex: 980, visibility: pos ? "visible" : "hidden" }}>
      {label}
      {keys ? <kbd>{keyLabel(keys)}</kbd> : null}
    </div>,
    document.body,
  );
}

export interface IconButtonProps {
  label: string;
  icon: ReactNode;
  onClick(): void;
  /** Tiptap-style binding shown in the tooltip ("Mod-Enter", "Backspace"). */
  keys?: string;
  pressed?: boolean;
  expanded?: boolean;
  danger?: boolean;
  disabled?: boolean;
  text?: string;
  /** In the Tab order (dialogs); toolbars use roving focus instead. */
  tabbable?: boolean;
}

/** Toolbar button: keeps the editor selection (no focus steal on mouse), names itself, shows label + shortcut. */
export function IconButton({ label, icon, onClick, keys, pressed, expanded, danger, disabled, text, tabbable }: IconButtonProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const [tip, setTip] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const show = (delay: number) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setTip(true), delay);
  };
  const hide = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setTip(false);
  };
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the cleanup runs on unmount only
  useEffect(() => hide, []);
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={`os-ib${danger ? " os-media-danger" : ""}`}
        aria-label={label}
        aria-keyshortcuts={keys ? keys.replace(/Mod/g, "Control") : undefined}
        aria-pressed={pressed}
        aria-expanded={expanded}
        disabled={disabled}
        tabIndex={tabbable ? 0 : -1}
        onMouseDown={(e) => e.preventDefault()}
        onMouseEnter={() => show(TIP_DELAY)}
        onMouseLeave={hide}
        onFocus={(e) => e.currentTarget.matches(":focus-visible") && show(0)}
        onBlur={hide}
        onClick={() => {
          hide();
          onClick();
        }}
      >
        {icon}
        {text ? <span className="os-media-btn-text">{text}</span> : null}
      </button>
      {/* oxlint-disable-next-line react/refs -- the anchor element is mounted before this opens */}
      {tip && ref.current ? <Tip anchor={ref.current} label={label} keys={keys} /> : null}
    </>
  );
}

/** ← → Home End move between the row's buttons; Esc hands focus back to the editor. */
export function rovingKeys(e: KeyboardEvent<HTMLElement>, onEscape: () => void): void {
  const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not([disabled])"));
  const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const go = (j: number) => {
    e.preventDefault();
    buttons[(j + buttons.length) % buttons.length]?.focus();
  };
  if (e.key === "ArrowRight") go(i + 1);
  else if (e.key === "ArrowLeft") go(i - 1);
  else if (e.key === "Home") go(0);
  else if (e.key === "End") go(buttons.length - 1);
  else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    onEscape();
  }
}

export function Sep() {
  return <span className="os-tb-sep" aria-hidden="true" />;
}
