// Keyboard shortcut sheet (Mod-/): every SHORTCUTS entry by group with key caps, searchable, with the page's word
// count in the footer. Modal: focus stays inside, Esc closes it and focus goes back where it was.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/core";
import { Search, X } from "lucide-react";
import { SHORTCUTS, type Shortcut } from "../../../ui/shortcuts";
import { keyCaps, keyLabel } from "../../../ui/keys";
import { fuzzyFilter } from "../../../ui/fuzzy";
import { EXTRA_KEYS } from "./keymap";
import { safely, viewDom } from "./useEditorState";

const GROUPS: Shortcut["group"][] = ["Text", "Blocks", "Lists", "Tables", "Insert", "Links", "Editing", "Navigation"];

/** Block shortcuts this feature binds that ui/shortcuts.ts does not list yet. */
const EXTRA: Shortcut[] = [
  { id: "duplicate", label: "Duplicate block", keys: [EXTRA_KEYS.duplicate], group: "Blocks" },
  { id: "moveUp", label: "Move block up", keys: [EXTRA_KEYS.moveUp], group: "Blocks" },
  { id: "moveDown", label: "Move block down", keys: [EXTRA_KEYS.moveDown], group: "Blocks" },
];

/** Shortcuts that work only when the host takes part (Mod-Alt-M needs the app's comment composer). */
const HOST_ONLY: Record<string, keyof SheetHost> = { comment: "canComment" };

export interface SheetHost {
  canComment: boolean;
}

const offered = (s: Shortcut, host: SheetHost) => (s.keys.length > 0 || !!s.note) && (!HOST_ONLY[s.id] || host[HOST_ONLY[s.id]!]);

export const sheetRows = (host: SheetHost): Shortcut[] =>
  [...SHORTCUTS, ...EXTRA.filter((x) => !SHORTCUTS.some((s) => s.id === x.id))].filter((s) => offered(s, host));

function Keys({ s }: { s: Shortcut }) {
  return (
    <span className="os-blk-keys">
      <span className="os-sr">{s.keys.map(keyLabel).join(" or ")}</span>
      {s.keys.map((k, i) => (
        <span key={k} className="os-blk-keyset" aria-hidden="true">
          {i > 0 ? <span className="os-blk-or">or</span> : null}
          {keyCaps(k).map((c, j) => (
            <kbd key={`${c}-${j}`} className="os-kbd">
              {c}
            </kbd>
          ))}
        </span>
      ))}
    </span>
  );
}

function Row({ s }: { s: Shortcut }) {
  const confluence = s.confluence && !s.keys.includes(s.confluence) ? `Confluence: ${keyLabel(s.confluence)}` : null;
  const note = s.note ?? confluence;
  return (
    <li className="os-blk-row">
      <span className="os-blk-row-label">
        {s.label}
        {note ? <span className="os-blk-note">{note}</span> : null}
      </span>
      {s.keys.length ? <Keys s={s} /> : null}
    </li>
  );
}

/** Tab and Shift-Tab cycle inside the dialog. */
function trapTab(e: KeyboardEvent<HTMLDivElement>): void {
  if (e.key !== "Tab") return;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>("input, button, [tabindex]:not([tabindex='-1'])")];
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last!.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first!.focus();
  }
}

function useCounts(editor: Editor, open: boolean): string {
  return useMemo(() => {
    if (!open) return "";
    const store = editor.storage as unknown as { characterCount?: { words(): number; characters(): number } };
    const fmt = new Intl.NumberFormat();
    const w = store.characterCount?.words() ?? 0;
    const c = store.characterCount?.characters() ?? 0;
    return `${fmt.format(w)} ${w === 1 ? "word" : "words"} · ${fmt.format(c)} characters`;
  }, [editor, open]);
}

export interface ShortcutSheetProps {
  editor: Editor;
  open: boolean;
  onClose(): void;
  /** The host takes comments (FeatureCtx.canComment): only then is Mod-Alt-M listed. */
  canComment?: boolean;
}

export function ShortcutSheet({ editor, open, onClose, canComment = false }: ShortcutSheetProps) {
  const [q, setQ] = useState("");
  const titleId = useId();
  const input = useRef<HTMLInputElement>(null);
  const back = useRef<Element | null>(null);
  const closeRef = useRef(onClose);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  closeRef.current = onClose;
  const counts = useCounts(editor, open);
  const rows = useMemo(() => fuzzyFilter(q, sheetRows({ canComment }), (s) => [s.label, s.group, ...s.keys.map(keyLabel)]), [q, canComment]);

  useEffect(() => {
    if (!open) return;
    back.current = document.activeElement;
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes
    setQ("");
    input.current?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      const el = back.current;
      const dom = viewDom(editor);
      if (!dom) return;
      if (!el || el === document.body || dom.contains(el)) safely(() => editor.commands.focus());
      else if (el instanceof HTMLElement && el.isConnected) el.focus({ preventScroll: true });
    };
  }, [open, editor]);

  if (!open) return null;
  return createPortal(
    <div className="os-blk-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()} data-os-editor-layer="" data-os-popover="">
      <div className="os-blk-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={trapTab}>
        <div className="os-blk-sheet-head">
          <h2 id={titleId}>Keyboard shortcuts</h2>
          <button type="button" className="os-ib" aria-label="Close" title="Close (Esc)" onClick={onClose}>
            <X size={16} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
        <div className="os-blk-sheet-search">
          <Search size={16} strokeWidth={1.75} aria-hidden className="os-blk-search-icon" />
          <input ref={input} className="os-field" placeholder="Search shortcuts" aria-label="Search shortcuts" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="os-blk-sheet-body" tabIndex={0} role="region" aria-label="Shortcuts">
          {rows.length === 0 ? <p className="os-blk-empty">No shortcut matches “{q}”.</p> : null}
          {GROUPS.map((g) => {
            const list = rows.filter((r) => r.group === g);
            return list.length ? (
              <section key={g} className="os-blk-group" aria-label={g}>
                <h3>{g}</h3>
                <ul>
                  {list.map((s) => (
                    <Row key={s.id} s={s} />
                  ))}
                </ul>
              </section>
            ) : null;
          })}
        </div>
        <div className="os-blk-sheet-foot">
          <span>{counts}</span>
          <span>
            Open this list with <kbd className="os-kbd">{keyLabel("Mod-/")}</kbd>
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
