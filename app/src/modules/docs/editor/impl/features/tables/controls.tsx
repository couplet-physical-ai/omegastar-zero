// Toolbar building blocks: icon button, menu button (MenuList in a Popover) and cell background swatches.
import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import type { Editor } from "@tiptap/core";
import { Check, ChevronDown } from "lucide-react";
import { MenuList } from "../../../ui/MenuList";
import { Popover } from "../../../ui/Popover";
import type { ColorToken } from "../../../../schema/types";
import { CELL_TOKENS } from "./color";
import type { TableAction } from "./actions";
import { focusSoon } from "./focus";

const keep = (e: { preventDefault(): void }) => e.preventDefault();

export interface BtnProps {
  label: string;
  keys?: string;
  icon: ReactNode;
  onRun(): void;
  pressed?: boolean;
  disabled?: boolean;
  className?: string;
}

/** An icon button that never takes focus from the editor on click (keyboard focus still works). */
export function Btn({ label, keys, icon, onRun, pressed, disabled, className }: BtnProps) {
  return (
    <button
      type="button"
      className={`os-ib${className ? ` ${className}` : ""}`}
      aria-label={label}
      aria-pressed={pressed}
      aria-disabled={disabled || undefined}
      data-tip={label}
      data-keys={keys}
      tabIndex={-1}
      onMouseDown={keep}
      onClick={() => !disabled && onRun()}
    >
      {icon}
    </button>
  );
}

export interface MenuBtnProps {
  label: string;
  icon: ReactNode;
  editor: Editor;
  items?: TableAction[];
  /** Custom popover body instead of a list (swatches); gets a close callback. */
  render?: (close: () => void) => ReactNode;
  disabled?: boolean;
}

/** A button that opens a menu below it; Esc returns to the button, a pick returns to the editor. */
export function MenuBtn({ label, icon, editor, items, render, disabled }: MenuBtnProps) {
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const popId = useId();
  const list = !render;
  useEffect(() => {
    if (!open || !list) return;
    return focusSoon(() => document.getElementById(popId)?.querySelector<HTMLElement>('[role="menu"] [tabindex="0"]'));
  }, [open, list, popId]);
  const toggle = () => !disabled && setOpen((o) => !o);
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" || disabled) return;
    e.preventDefault();
    setOpen(true);
  };
  const close = () => setOpen(false);
  const pick = (it: TableAction) => {
    it.run(editor);
    if (!it.keepOpen) close();
  };
  return (
    <>
      <button
        ref={btn}
        type="button"
        className="os-ib os-tbl-menubtn"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-disabled={disabled || undefined}
        data-tip={label}
        tabIndex={-1}
        onMouseDown={keep}
        onClick={toggle}
        onKeyDown={onKey}
      >
        {icon}
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      <Popover
        open={open}
        /* oxlint-disable-next-line react/refs -- the anchor element is mounted before this opens */
        anchor={btn.current}
        placement="bottom-start"
        fitHeight
        id={popId}
        /* oxlint-disable-next-line react/refs -- the anchor element is mounted before this opens */
        inside={[btn.current]}
        onClose={(why) => {
          close();
          if (why === "escape") btn.current?.focus();
        }}
      >
        {render ? render(close) : <MenuList focusable label={label} items={items ?? []} active={active} onActive={setActive} onPick={(it) => pick(it as TableAction)} />}
      </Popover>
    </>
  );
}

const TOKEN_NAMES: Record<ColorToken, string> = {
  gray: "Gray", red: "Red", orange: "Orange", yellow: "Yellow", green: "Green", teal: "Teal", blue: "Blue", purple: "Purple", pink: "Pink",
};

/** The doc palette lives on .os-doc; popovers are portaled, so they borrow it from the editor. */
function paletteVars(editor: Editor): CSSProperties {
  const doc = editor.view.dom.closest(".os-doc") ?? editor.view.dom;
  const cs = getComputedStyle(doc);
  const vars: Record<string, string> = { "--doc-cell-mix": cs.getPropertyValue("--doc-cell-mix") || "16%" };
  for (const t of CELL_TOKENS) vars[`--doc-c-${t}`] = cs.getPropertyValue(`--doc-c-${t}`);
  return vars as CSSProperties;
}

export interface SwatchesProps {
  editor: Editor;
  value: ColorToken | null;
  onPick(token: ColorToken | null): void;
  /** Take focus when shown (the swatch popover; not when it sits under a menu). */
  autoFocus?: boolean;
}

/** Cell background swatches: each shows the real cell tint plus a dot of its colour; arrows move between them. */
export function Swatches({ editor, value, onPick, autoFocus }: SwatchesProps) {
  const box = useRef<HTMLDivElement>(null);
  const style = paletteVars(editor);
  useEffect(() => {
    if (!autoFocus) return;
    return focusSoon(() => box.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? box.current?.querySelector<HTMLElement>("button"));
  }, [autoFocus]);
  const onKey = (e: KeyboardEvent) => {
    const all = [...(box.current?.querySelectorAll<HTMLElement>("button") ?? [])];
    const i = all.indexOf(document.activeElement as HTMLElement);
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 5, ArrowUp: -5 }[e.key];
    if (!step || i < 0) return;
    e.preventDefault();
    all[Math.max(0, Math.min(all.length - 1, i + step))]?.focus();
  };
  const tokens: (ColorToken | null)[] = [null, ...CELL_TOKENS];
  return (
    <div ref={box} className="os-swatches os-tbl-swatches" role="radiogroup" aria-label="Cell background" style={style} onKeyDown={onKey}>
      {tokens.map((t) => (
        <button
          key={t ?? "none"}
          type="button"
          role="radio"
          className="os-swatch os-tbl-swatch"
          data-token={t ?? "none"}
          aria-checked={value === t}
          aria-label={t ? TOKEN_NAMES[t] : "No background"}
          title={t ? TOKEN_NAMES[t] : "No background"}
          tabIndex={value === t ? 0 : -1}
          onMouseDown={keep}
          onClick={() => onPick(t)}
        >
          <span className="os-tbl-swatch-fill" aria-hidden="true">
            {value === t ? <Check size={14} /> : null}
          </span>
        </button>
      ))}
    </div>
  );
}
