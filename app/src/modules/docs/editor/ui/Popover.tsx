// One floating layer for every editor popover (menus, pickers, link card): portal on body, fixed position
// next to a live anchor (re-read on scroll/resize, never cached), Esc claimed only when it closes something.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { autoUpdate, computePosition, flip, hide, offset, shift, size, type Placement, type Rect, type VirtualElement } from "@floating-ui/dom";
import { visibleRect } from "../../host/keyboard";

export type Anchor = Element | VirtualElement | (() => DOMRect | null);

/** Where a popover may go: the screen, less an on-screen keyboard (a menu under it could not be seen). */
function screenRect(): Rect | "viewport" {
  return (typeof window !== "undefined" && visibleRect()) || "viewport";
}

function virtual(anchor: Anchor): Element | VirtualElement {
  if (typeof anchor !== "function") return anchor;
  return { getBoundingClientRect: () => anchor() ?? new DOMRect(-9999, -9999, 0, 0) };
}

export interface PopoverProps {
  open: boolean;
  anchor: Anchor | null;
  placement?: Placement;
  gap?: number;
  onClose?(reason: "escape" | "outside"): void;
  children: ReactNode;
  className?: string;
  /** Role and label for assistive tech (menus pass their own). */
  role?: string;
  label?: string;
  /** Keep the popover's height within the viewport (lists scroll). */
  fitHeight?: boolean;
  /** Elements whose clicks do not count as "outside" (the button that opened it). */
  inside?: (Element | null)[];
  style?: CSSProperties;
  id?: string;
  /** A bar or toast shown with the selection (table/media/rich bars, find, toasts), not a popover the reader opened:
   * it carries no `data-os-popover`, so the selection bubble does not step aside for it. */
  bar?: boolean;
}

const LAYER = 970;

export function Popover({ open, anchor, placement = "bottom-start", gap = 6, onClose, children, className, role, label, fitHeight, inside, style, id, bar }: PopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number; hidden: boolean; maxH?: number } | null>(null);
  const closeRef = useRef(onClose);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  closeRef.current = onClose;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!open || !anchor || !el) {
      setPos(null);
      return;
    }
    const ref0 = virtual(anchor);
    const update = () => {
      const rootBoundary = screenRect();
      void computePosition(ref0, el, {
        strategy: "fixed",
        placement,
        middleware: [
          offset(gap),
          flip({ padding: 8, rootBoundary }),
          shift({ padding: 8, rootBoundary }),
          ...(fitHeight ? [size({ padding: 8, rootBoundary, apply: ({ availableHeight }) => el.style.setProperty("--pop-max-h", `${Math.max(120, Math.floor(availableHeight))}px`) })] : []),
          hide(),
        ],
      }).then(({ x, y, middlewareData }) => setPos({ x, y, hidden: !!middlewareData.hide?.referenceHidden }));
    };
    // A phone's keyboard coming or going changes the room (the visual viewport), not the window.
    const vv = window.visualViewport;
    vv?.addEventListener("resize", update);
    const target = "contextElement" in ref0 || ref0 instanceof Element ? ref0 : null;
    if (target) {
      const stop = autoUpdate(target as Element, el, update);
      return () => {
        stop();
        vv?.removeEventListener("resize", update);
      };
    }
    update();
    const opts = { capture: true, passive: true };
    window.addEventListener("scroll", update, opts);
    window.addEventListener("resize", update, opts);
    return () => {
      window.removeEventListener("scroll", update, opts);
      window.removeEventListener("resize", update, opts);
      vv?.removeEventListener("resize", update);
    };
  }, [open, anchor, placement, gap, fitHeight]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !closeRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current("escape");
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || inside?.some((x) => x?.contains(t))) return;
      closeRef.current?.("outside");
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onDown, true);
    };
  }, [open, inside]);

  if (!open) return null;
  const s: CSSProperties = {
    position: "fixed",
    left: pos?.x ?? -9999,
    top: pos?.y ?? -9999,
    zIndex: LAYER,
    visibility: pos && !pos.hidden ? "visible" : "hidden",
    ...style,
  };
  return createPortal(
    <div ref={ref} id={id} className={`os-pop${className ? ` ${className}` : ""}`} style={s} role={role} aria-label={label} data-os-editor-layer="" data-os-popover={bar ? undefined : ""}>
      {children}
    </div>,
    document.body,
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
