// A small anchored panel for the Docs column (the space switcher, notifications): drawn on <body> so the column's
// scroll never clips it. Escape, a click outside or Tab away closes it; focus goes back to its button.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

export interface PopoverProps {
  /** The button that opened it (kept out of "click outside"). */
  anchor: HTMLElement;
  /** `below` the button, or `beside` the sidebar's right edge, top-aligned with the button. */
  placement: "below" | "beside";
  label: string;
  width: number;
  onClose(): void;
  className?: string;
  children: ReactNode;
}

interface Box {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
}

const M = 8;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));

function place(anchor: HTMLElement, placement: PopoverProps["placement"], want: number, height: number): Box {
  const r = anchor.getBoundingClientRect();
  const width = Math.min(want, innerWidth - 2 * M);
  if (placement === "below") {
    const left = clamp(r.left, M, innerWidth - width - M);
    return { left, top: r.bottom + 4, width, maxHeight: Math.max(200, innerHeight - r.bottom - 4 - M) };
  }
  const edge = anchor.closest(".sidebar")?.getBoundingClientRect().right ?? r.right;
  const maxHeight = Math.min(560, innerHeight - 2 * M);
  const top = clamp(r.top - 6, M, innerHeight - Math.min(height || maxHeight, maxHeight) - M);
  return { left: clamp(edge + 6, M, innerWidth - width - M), top, width, maxHeight };
}

/** Close on Escape (handled here, so the narrow-window drawer behind stays open), outside clicks and Tab away. */
function useDismiss(ref: RefObject<HTMLDivElement | null>, anchor: HTMLElement, onClose: () => void) {
  const close = useRef(onClose);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  close.current = onClose;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      e.preventDefault();
      anchor.focus({ preventScroll: true });
      close.current();
    };
    const down = (e: MouseEvent) => !el.contains(e.target as Node) && !anchor.contains(e.target as Node) && close.current();
    const out = (e: FocusEvent) => {
      const to = e.relatedTarget as Node | null;
      if (to && !el.contains(to) && !anchor.contains(to)) close.current();
    };
    el.addEventListener("keydown", key);
    el.addEventListener("focusout", out);
    addEventListener("mousedown", down, true);
    return () => {
      el.removeEventListener("keydown", key);
      el.removeEventListener("focusout", out);
      removeEventListener("mousedown", down, true);
    };
  }, [ref, anchor]);
}

export function Popover({ anchor, placement, label, width, onClose, className, children }: PopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Box>(() => place(anchor, placement, width, 0));
  useLayoutEffect(() => {
    const fit = () => setBox(place(anchor, placement, width, ref.current?.offsetHeight ?? 0));
    fit();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    if (ref.current) ro?.observe(ref.current);
    addEventListener("resize", fit);
    return () => {
      ro?.disconnect();
      removeEventListener("resize", fit);
    };
  }, [anchor, placement, width]);
  useDismiss(ref, anchor, onClose);
  // Focus starts on its `[data-autofocus]` control, else on the panel itself (its content may move it on).
  useLayoutEffect(() => {
    (ref.current?.querySelector<HTMLElement>("[data-autofocus]") ?? ref.current)?.focus({ preventScroll: true });
  }, []);
  // Closed by picking something: focus goes back to the button unless the pick moved it on purpose.
  useEffect(
    () => () => {
      const a = document.activeElement;
      if (anchor.isConnected && (!a || a === document.body)) anchor.focus({ preventScroll: true });
    },
    [anchor],
  );
  return createPortal(
    <div ref={ref} role="dialog" aria-label={label} tabIndex={-1} data-os-popover="" className={`docs-pop${className ? ` ${className}` : ""}`} style={box}>
      {children}
    </div>,
    document.body,
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
