// Find and replace: a compact bar floating at the top right of the visible page. Enter / Shift-Enter step,
// Alt-C / Alt-W toggle case and whole word, Esc closes (only when focus is in the bar) and selects the match.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { CaseSensitive, ChevronDown, ChevronRight, ChevronUp, WholeWord, X } from "lucide-react";
import { Popover } from "../../../ui/Popover";
import { keyLabel } from "../../../ui/keys";
import { findKey, type FindState } from "./find/plugin";
import { MAX_MATCHES } from "./find/search";
import { focusWhenVisible, useEditorValue, visibleBand } from "./useEditorState";

export interface FindBarProps {
  editor: Editor;
  host: HTMLElement;
  open: boolean;
  /** Bumped on every open request, so a second Mod-F refocuses the field. */
  seed: number;
  /** Text to search for (the selection when the bar was opened). */
  initial: string;
  onClose(): void;
}

const QUERY_MS = 120;
const I = { size: 16, strokeWidth: 1.75, "aria-hidden": true } as const;

function countLabel(s: FindState | undefined, replaced: number | null): string {
  if (replaced !== null) return `${replaced} replaced`;
  if (!s?.opts.query) return "";
  const n = s.matches.length;
  if (!n) return "No results";
  return `${s.current + 1} of ${n >= MAX_MATCHES ? `${n}+` : n}`;
}

function reveal(host: HTMLElement): void {
  requestAnimationFrame(() => {
    const el = host.querySelector(".os-find-cur");
    if (!el) return;
    const r = el.getBoundingClientRect();
    const band = visibleBand(host);
    if (r.top < band.top + 56 || r.bottom > band.bottom - 16) el.scrollIntoView({ block: "center", inline: "nearest" });
  });
}

function IconButton({ label, keys, onClick, pressed, disabled, children }: { label: string; keys?: string; onClick(): void; pressed?: boolean; disabled?: boolean; children: ReactNode }) {
  return (
    <button type="button" className="os-ib" aria-label={label} title={keys ? `${label} (${keys})` : label} aria-pressed={pressed} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
}

/** Esc closes the bar only while focus is inside it (window capture, so host dialogs never see it). */
function useEscape(open: boolean, bar: RefObject<HTMLDivElement | null>, close: () => void) {
  const closeRef = useRef(close);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || !bar.current?.contains(document.activeElement)) return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, bar]);
}

export function FindBar({ editor, host, open, seed, initial, onClose }: FindBarProps) {
  const [query, setQuery] = useState("");
  const [replace, setReplace] = useState("");
  const [caseSensitive, setCase] = useState(false);
  const [wholeWord, setWhole] = useState(false);
  const [showReplace, setShowReplace] = useState(false);
  const [replaced, setReplaced] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const state = useEditorValue(editor, (e) => findKey.getState(e.state));
  const editable = useEditorValue(editor, (e) => e.isEditable);
  const n = state?.matches.length ?? 0;

  useEffect(() => {
    if (!open) return;
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes
    if (initial) setQuery(initial);
    return focusWhenVisible(() => input.current, (el) => (el as HTMLInputElement).select());
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- listed on purpose to re-run when they change
  }, [open, seed, initial]);

  useEffect(() => {
    if (!open) return;
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes
    setReplaced(null);
    const run = () => {
      editor.commands.osFindSet({ query, caseSensitive, wholeWord });
      if (query) reveal(host);
    };
    // Short queries match everywhere on a long page: wait for the next keystroke before painting them.
    if (query.length > 2 || !query) return run();
    const t = setTimeout(run, QUERY_MS);
    return () => clearTimeout(t);
  }, [open, query, caseSensitive, wholeWord, editor, host]);

  const close = useCallback(() => {
    const s = findKey.getState(editor.state);
    const m = s?.matches[s.current];
    editor.commands.osFindClose();
    if (m) editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, m.from, m.to)));
    editor.view.focus();
    onClose();
  }, [editor, onClose]);
  useEscape(open, bar, close);

  const go = (dir: 1 | -1) => {
    if (editor.commands.osFindStep(dir)) reveal(host);
  };
  const replaceOne = () => {
    if (editor.commands.osReplaceCurrent(replace)) reveal(host);
  };
  const replaceAll = () => {
    const count = n;
    if (editor.commands.osReplaceAll(replace)) setReplaced(count);
  };
  const toggles = (e: KeyboardEvent) => {
    if (!e.altKey || e.metaKey || e.ctrlKey) return false;
    if (e.code === "KeyC") setCase((v) => !v);
    else if (e.code === "KeyW") setWhole((v) => !v);
    else return false;
    e.preventDefault();
    return true;
  };
  const onFindKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (toggles(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      go(e.shiftKey ? -1 : 1);
    } else if (e.key.toLowerCase() === "f" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      e.currentTarget.select();
    }
  };
  const onReplaceKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (toggles(e) || e.key !== "Enter") return;
    e.preventDefault();
    if (e.metaKey || e.ctrlKey) replaceAll();
    else replaceOne();
  };

  const anchor = useCallback(() => {
    const r = host.getBoundingClientRect();
    const band = visibleBand(host);
    return new DOMRect(Math.min(r.right, band.right) - 12, Math.max(r.top, band.top) + 8, 0, 0);
  }, [host]);
  const canReplace = editable && showReplace;
  return (
    <Popover open={open} anchor={anchor} placement="bottom-end" gap={0} className="os-find" role="search" label="Find and replace" bar>
      <div ref={bar} className="os-find-bar">
        <div className="os-find-row">
          {editable ? (
            <IconButton label={showReplace ? "Hide replace" : "Show replace"} onClick={() => setShowReplace((v) => !v)} pressed={showReplace}>
              <ChevronRight {...I} className={showReplace ? "os-find-open" : undefined} />
            </IconButton>
          ) : null}
          <div className="os-find-field">
            <input ref={input} className="os-field" placeholder="Find in page" aria-label="Find in page" value={query} spellCheck={false} onChange={(e) => setQuery(e.target.value)} onKeyDown={onFindKey} />
            <span className="os-find-count" aria-live="polite">{countLabel(state, replaced)}</span>
          </div>
          <IconButton label="Match case" keys={keyLabel("Alt-c")} pressed={caseSensitive} onClick={() => setCase((v) => !v)}>
            <CaseSensitive {...I} />
          </IconButton>
          <IconButton label="Whole word" keys={keyLabel("Alt-w")} pressed={wholeWord} onClick={() => setWhole((v) => !v)}>
            <WholeWord {...I} />
          </IconButton>
          <span className="os-tb-sep" aria-hidden="true" />
          <IconButton label="Previous match" keys={keyLabel("Shift-Enter")} disabled={!n} onClick={() => go(-1)}>
            <ChevronUp {...I} />
          </IconButton>
          <IconButton label="Next match" keys={keyLabel("Enter")} disabled={!n} onClick={() => go(1)}>
            <ChevronDown {...I} />
          </IconButton>
          <IconButton label="Close" keys="Esc" onClick={close}>
            <X {...I} />
          </IconButton>
        </div>
        {canReplace ? (
          <div className="os-find-row os-find-replace">
            <input className="os-field" placeholder="Replace with" aria-label="Replace with" value={replace} spellCheck={false} onChange={(e) => setReplace(e.target.value)} onKeyDown={onReplaceKey} />
            <button type="button" className="os-ib os-find-text" disabled={!n} title={`Replace (${keyLabel("Enter")})`} onClick={replaceOne}>
              Replace
            </button>
            <button type="button" className="os-ib os-find-text" disabled={!n} title={`Replace all (${keyLabel("Mod-Enter")})`} onClick={replaceAll}>
              Replace all
            </button>
          </div>
        ) : null}
      </div>
    </Popover>
  );
}
