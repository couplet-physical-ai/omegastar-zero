// Text colour + highlight picker: the doc's own content palette (read from the editor's `.os-doc`, so it follows
// the theme). Text swatches are an "A" in that colour; highlight swatches a small filled square. Arrows move.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import type { Editor } from "@tiptap/core";
import { Ban } from "lucide-react";
import type { ColorToken } from "../../../../../schema/types";
import { COLOR_NAMES, COLORS } from "../actions";
import { focusWhenShown } from "./focus";
import { TipLayer } from "./tips";

export type ColorKind = "text" | "highlight";
const COLS = 5;

/** The palette variables of the editor's document, copied onto the picker (it lives in a body portal). */
export function paletteVars(editor: Editor): CSSProperties {
  const doc = editor.view.dom.closest(".os-doc") ?? editor.view.dom;
  const cs = getComputedStyle(doc);
  const vars: Record<string, string> = {};
  for (const c of COLORS) vars[`--doc-c-${c}`] = cs.getPropertyValue(`--doc-c-${c}`).trim();
  vars["--doc-mark-mix"] = cs.getPropertyValue("--doc-mark-mix").trim() || "30%";
  return vars as CSSProperties;
}

interface GroupProps {
  kind: ColorKind;
  value: ColorToken | null;
  onPick(kind: ColorKind, color: ColorToken | null): void;
  autoFocus?: boolean;
}

const SWATCHES: (ColorToken | null)[] = [null, ...COLORS];

function swatchLabel(kind: ColorKind, c: ColorToken | null): string {
  if (c) return COLOR_NAMES[c];
  return kind === "text" ? "Default colour" : "No highlight";
}

function Glyph({ kind, color }: { kind: ColorKind; color: ColorToken | null }) {
  if (kind === "text") return <span className="os-fmt-sw-a" style={color ? ({ "--sw": `var(--doc-c-${color})` } as CSSProperties) : undefined}>A</span>;
  if (!color) return <Ban size={14} strokeWidth={2} className="os-fmt-sw-none" aria-hidden="true" />;
  return <span className="os-fmt-sw-hl" style={{ "--sw": `var(--doc-c-${color})` } as CSSProperties} />;
}

const MOVES: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: COLS, ArrowUp: -COLS };

function SwatchGroup({ kind, value, onPick, autoFocus }: GroupProps) {
  const ref = useRef<HTMLDivElement>(null);
  const checked = Math.max(0, SWATCHES.indexOf(value));
  const [focus, setFocus] = useState(checked);
  useEffect(() => {
    if (autoFocus) return focusWhenShown(() => ref.current?.querySelectorAll<HTMLElement>("[role=radio]")[checked]);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- left out on purpose: a change there needs no re-run
  }, [autoFocus]); // eslint-disable-line react-hooks/exhaustive-deps
  const onKey = (e: KeyboardEvent) => {
    const d = MOVES[e.key];
    if (d === undefined) return;
    e.preventDefault();
    const next = (focus + d + SWATCHES.length) % SWATCHES.length;
    setFocus(next);
    ref.current?.querySelectorAll<HTMLElement>("[role=radio]")[next]?.focus();
  };
  const title = kind === "text" ? "Text colour" : "Highlight";
  return (
    <div className="os-fmt-swgroup">
      <div className="os-menu-group" aria-hidden="true">{title}</div>
      <div ref={ref} className="os-swatches" role="radiogroup" aria-label={title} onKeyDown={onKey}>
        {SWATCHES.map((c, i) => (
          <button
            key={c ?? "none"}
            type="button"
            role="radio"
            className="os-swatch"
            aria-checked={i === checked}
            aria-label={swatchLabel(kind, c)}
            data-tip={swatchLabel(kind, c)}
            tabIndex={i === focus ? 0 : -1}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPick(kind, c)}
          >
            <Glyph kind={kind} color={c} />
          </button>
        ))}
      </div>
    </div>
  );
}

export interface ColorPickerProps {
  editor: Editor;
  text: ColorToken | null;
  highlight: ColorToken | null;
  onPick(kind: ColorKind, color: ColorToken | null): void;
  /** Which group takes focus when the picker opens. */
  focus?: ColorKind;
}

export function ColorPicker({ editor, text, highlight, onPick, focus = "text" }: ColorPickerProps) {
  const vars = useMemo(() => paletteVars(editor), [editor]);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  return (
    <div ref={setRoot} className="os-fmt-colors" style={vars}>
      <SwatchGroup kind="text" value={text} onPick={onPick} autoFocus={focus === "text"} />
      <SwatchGroup kind="highlight" value={highlight} onPick={onPick} autoFocus={focus === "highlight"} />
      <TipLayer root={root} />
    </div>
  );
}
