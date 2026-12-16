// Table size picker: hover or arrow across a 10 × 8 grid, Enter or click inserts. Typing a character instead
// returns to the editor with that character (no lost keystrokes).
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Editor } from "@tiptap/core";
import { Popover, type Anchor } from "../../../ui/Popover";
import { closePicker, type PickerRequest } from "./bus";
import { focusSoon } from "./focus";

const COLS = 10;
const ROWS = 8;
const START = { cols: 3, rows: 3 };

const ARROWS: Record<string, [number, number]> = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] };
const clamp = (n: number, max: number) => Math.max(1, Math.min(max, n));

function caretAnchor(editor: Editor): Anchor {
  return () => {
    if (editor.isDestroyed) return null;
    const c = editor.view.coordsAtPos(editor.state.selection.from);
    return new DOMRect(c.left, c.top, 0, c.bottom - c.top);
  };
}

export function TablePicker({ editor, req }: { editor: Editor; req: PickerRequest }) {
  const [size, setSize] = useState(START);
  const [header, setHeader] = useState(req.header);
  const grid = useRef<HTMLDivElement>(null);
  const uid = useId();
  const anchor = useMemo(() => req.anchor ?? caretAnchor(editor), [req, editor]);
  useEffect(() => focusSoon(() => grid.current), []);
  const insert = (s = size) => {
    closePicker(editor);
    editor.chain().focus().osInsertTable({ rows: s.rows, cols: s.cols, header }).run();
  };
  const onKey = (e: KeyboardEvent) => {
    const d = ARROWS[e.key];
    if (d) {
      e.preventDefault();
      setSize((s) => ({ cols: clamp(s.cols + d[0], COLS), rows: clamp(s.rows + d[1], ROWS) }));
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      insert();
    } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      closePicker(editor);
      editor.chain().focus().insertContent({ type: "text", text: e.key }).run();
    }
  };
  const cellId = (r: number, c: number) => `${uid}-${r}-${c}`;
  return (
    <Popover
      open
      anchor={anchor}
      placement="bottom-start"
      className="os-tbl-picker"
      role="dialog"
      label="Insert table"
      onClose={(why) => {
        closePicker(editor);
        if (why === "escape") editor.commands.focus();
      }}
    >
      <div className="os-tbl-picker-head">
        <span>Insert table</span>
        <span className="os-tbl-picker-size" aria-live="polite">
          {size.cols} × {size.rows}
        </span>
      </div>
      <div
        ref={grid}
        className="os-tbl-picker-grid"
        role="grid"
        tabIndex={0}
        aria-label={`Table size: ${size.cols} columns, ${size.rows} rows. Arrow keys change it, Enter inserts.`}
        aria-activedescendant={cellId(size.rows, size.cols)}
        onKeyDown={onKey}
      >
        {Array.from({ length: ROWS }, (_, r) => (
          <div key={r} role="row" className="os-tbl-picker-row">
            {Array.from({ length: COLS }, (_col, c) => (
              <div
                key={c}
                id={cellId(r + 1, c + 1)}
                role="gridcell"
                aria-selected={r < size.rows && c < size.cols}
                aria-label={`${c + 1} by ${r + 1}`}
                className="os-tbl-picker-cell"
                data-on={r < size.rows && c < size.cols ? "" : undefined}
                onMouseEnter={() => setSize({ cols: c + 1, rows: r + 1 })}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => insert({ cols: c + 1, rows: r + 1 })}
              />
            ))}
          </div>
        ))}
      </div>
      <label className="os-tbl-picker-opt">
        <input type="checkbox" checked={header} onChange={(e) => setHeader(e.target.checked)} onMouseDown={(e) => e.stopPropagation()} />
        Header row
      </label>
    </Popover>
  );
}
