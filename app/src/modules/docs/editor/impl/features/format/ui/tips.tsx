// One delegated tooltip per surface: any `[data-tip]` inside `root` shows its label and `data-keys` shortcut
// after a short rest (instantly while moving between buttons). Visual only: buttons carry aria-label/keyshortcuts.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { computePosition, flip, offset, shift } from "@floating-ui/dom";
import { isMac, keyLabel } from "../../../../ui/keys";
import { shortcut } from "../../../../ui/shortcuts";

const OPEN_MS = 450;
const WARM_MS = 600;

/** `data-tip` / `data-keys` / `aria-*` props for a control, keys from the shortcut table (`ui/shortcuts.ts`). */
export function tipProps(label: string, shortcutId?: string, binding?: string) {
  const keys = binding ?? (shortcutId ? shortcut(shortcutId)?.keys[0] : undefined);
  return { "aria-label": label, "data-tip": label, "data-keys": keys, "aria-keyshortcuts": keys ? ariaKeys(keys) : undefined };
}

export function ariaKeys(binding: string): string {
  const parts = binding.split(/-(?!$)/);
  const key = parts.pop() ?? "";
  const mods = parts.map((m) => (m === "Mod" ? (isMac ? "Meta" : "Control") : m === "Ctrl" ? "Control" : m));
  return [...mods, key.length === 1 ? key.toUpperCase() : key].join("+");
}

interface Shown {
  el: HTMLElement;
  label: string;
  keys?: string;
}

function target(e: Event): HTMLElement | null {
  const el = (e.target as Element | null)?.closest?.("[data-tip]");
  return el instanceof HTMLElement && !el.matches("[aria-expanded='true']") ? el : null;
}

function useTipEvents(root: HTMLElement | null, setShown: (s: Shown | null) => void) {
  useEffect(() => {
    if (!root) return;
    let timer = 0;
    let warmUntil = 0;
    let current: HTMLElement | null = null;
    const show = (el: HTMLElement, delay: number) => {
      if (el === current) return;
      current = el;
      window.clearTimeout(timer);
      const open = () => setShown({ el, label: el.dataset.tip ?? "", keys: el.dataset.keys || undefined });
      timer = window.setTimeout(open, Date.now() < warmUntil ? 0 : delay);
    };
    const cancel = () => {
      window.clearTimeout(timer);
      setShown(null);
    };
    const hide = () => {
      if (current) warmUntil = Date.now() + WARM_MS;
      current = null;
      cancel();
    };
    const over = (e: Event) => {
      const el = target(e);
      if (el) show(el, OPEN_MS);
      else hide();
    };
    const focus = (e: FocusEvent) => {
      const el = target(e);
      const moved = e.relatedTarget instanceof Node && root.contains(e.relatedTarget);
      if (el && moved && el.matches(":focus-visible")) show(el, 0);
    };
    root.addEventListener("pointerover", over);
    root.addEventListener("pointerleave", hide);
    root.addEventListener("focusin", focus);
    root.addEventListener("focusout", hide);
    root.addEventListener("pointerdown", cancel);
    root.addEventListener("keydown", cancel);
    return () => {
      window.clearTimeout(timer);
      root.removeEventListener("pointerover", over);
      root.removeEventListener("pointerleave", hide);
      root.removeEventListener("focusin", focus);
      root.removeEventListener("focusout", hide);
      root.removeEventListener("pointerdown", cancel);
      root.removeEventListener("keydown", cancel);
    };
  }, [root, setShown]);
}

export function TipLayer({ root, placement = "bottom" }: { root: HTMLElement | null; placement?: "top" | "bottom" }) {
  const [shown, setShown] = useState<Shown | null>(null);
  const tip = useRef<HTMLDivElement>(null);
  useTipEvents(root, setShown);
  useEffect(() => {
    const el = tip.current;
    if (!shown || !el) return;
    void computePosition(shown.el, el, { strategy: "fixed", placement, middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 })] }).then(({ x, y }) => {
      el.style.left = `${x}px`;
      el.style.top = `${y}px`;
      el.style.visibility = "visible";
    });
  }, [shown, placement]);
  if (!shown || !shown.label) return null;
  return createPortal(
    <div ref={tip} className="os-tip os-fmt-tip" aria-hidden="true" style={{ position: "fixed", left: -9999, top: -9999, visibility: "hidden" }}>
      {shown.label}
      {shown.keys ? <kbd>{keyLabel(shown.keys)}</kbd> : null}
    </div>,
    document.body,
  );
}
