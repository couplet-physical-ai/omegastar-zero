// One tooltip for a whole bar: any descendant with data-tip (and optional data-keys) shows its label and shortcut
// after a short hover, or at once on keyboard focus. Positioned live next to the element.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { computePosition, flip, offset, shift } from "@floating-ui/dom";
import { keyLabel } from "../../../ui/keys";

const HOVER_MS = 450;

const tipTarget = (t: EventTarget | null) => (t instanceof Element ? (t.closest("[data-tip]") as HTMLElement | null) : null);

export function TipLayer({ root }: { root: HTMLElement | null }) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const tip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!root) return;
    let timer = 0;
    const show = (t: HTMLElement | null, delay: number) => {
      window.clearTimeout(timer);
      if (!t) return setEl(null);
      timer = window.setTimeout(() => setEl(t), delay);
    };
    const over = (e: PointerEvent) => show(tipTarget(e.target), HOVER_MS);
    const out = (e: PointerEvent) => !tipTarget(e.relatedTarget) && show(null, 0);
    const focus = (e: FocusEvent) => show((e.target as Element).matches?.(":focus-visible") ? tipTarget(e.target) : null, 0);
    const hide = () => show(null, 0);
    root.addEventListener("pointerover", over);
    root.addEventListener("pointerout", out);
    root.addEventListener("focusin", focus);
    root.addEventListener("focusout", hide);
    root.addEventListener("pointerdown", hide);
    return () => {
      window.clearTimeout(timer);
      root.removeEventListener("pointerover", over);
      root.removeEventListener("pointerout", out);
      root.removeEventListener("focusin", focus);
      root.removeEventListener("focusout", hide);
      root.removeEventListener("pointerdown", hide);
    };
  }, [root]);
  useLayoutEffect(() => {
    const t = tip.current;
    if (!el || !t) return;
    void computePosition(el, t, { strategy: "fixed", placement: "top", middleware: [offset(6), flip({ padding: 6 }), shift({ padding: 6 })] }).then(({ x, y }) => {
      t.style.left = `${x}px`;
      t.style.top = `${y}px`;
      t.style.visibility = "visible";
    });
  }, [el]);
  if (!el || !el.isConnected) return null;
  const keys = el.dataset.keys;
  return createPortal(
    <div ref={tip} className="os-tip os-tbl-tip" role="tooltip" data-os-editor-layer="">
      {el.dataset.tip}
      {keys ? <kbd>{keyLabel(keys)}</kbd> : null}
    </div>,
    document.body,
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
