// The comment box: a growing textarea with @mention autocomplete (↑ ↓, Enter or Tab picks), ⌘/Ctrl+Enter sends,
// Escape cancels. Sending clears it at once (optimistic); a refusal puts the text back with the server's hint.

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { AlertCircle } from "lucide-react";
import { keys } from "../../../host/human";
import { docs } from "../../../data/store";
import type { Principal } from "../../../data/types";
import { personId } from "../../../data/people";
import { Avatar } from "../../../shell/ui";
import { mentionQuery, textToBody, type MentionPick, type PMNode } from "./body";
import { cx } from "./ctx";
import { errorWords } from "./model";
import { savedAnyway as isSaved } from "../../../data/codeWords";

export interface ComposerDraft {
  text: string;
  mentions: MentionPick[];
  body: PMNode;
}

export interface ComposerProps {
  label: string;
  placeholder: string;
  submitLabel: string;
  initialText?: string;
  initialMentions?: MentionPick[];
  initialError?: string | null;
  /** One quiet line until focused (replies, the page box). */
  collapsed?: boolean;
  autoFocus?: boolean;
  /** Edits keep the text until the server answers; new comments clear at once. */
  clearOnSend?: boolean;
  onSubmit(d: ComposerDraft): Promise<unknown> | void;
  onCancel?(): void;
  className?: string;
}

const MAX_HITS = 8;

/** People matching the "@query" being typed (debounced; the latest answer wins). */
function usePeople(q: string | null): Principal[] {
  const [hits, setHits] = useState<Principal[]>([]);
  useEffect(() => {
    if (q === null) {
      // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes, as in the Folio source
      setHits([]);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      docs().principals(q, "person").then(
        (r) => live && setHits(r.items.filter((p) => p.kind === "person" && personId(p)).slice(0, MAX_HITS)),
        () => live && setHits([]),
      );
    }, 120);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q]);
  return hits;
}

/** The mention list's state for the text and caret: what is asked, the hits, the highlighted one. */
function useMentionList(text: string, caret: number) {
  const mq = mentionQuery(text, caret);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const none = mq === null;
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes, as in the Folio source
    if (none) setDismissed(null);
  }, [none]);
  const asking = mq && mq.start !== dismissed ? mq : null;
  const hits = usePeople(asking ? asking.q : null);
  // The choice belongs to the hits it was made in: new hits start at the first, with no effect to race an arrow key.
  const [pick, setPick] = useState<{ hits: Principal[]; i: number }>({ hits, i: 0 });
  const active = pick.hits === hits ? pick.i : 0;
  const setActive = (i: number) => setPick({ hits, i });
  const open = !!asking && hits.length > 0;
  return { mq: asking, hits, open, active: Math.min(active, Math.max(0, hits.length - 1)), setActive, dismiss: () => setDismissed(mq?.start ?? null) };
}

function autosize(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = "auto";
  if (el.scrollHeight > 0) el.style.height = `${Math.min(el.scrollHeight + 2, 240)}px`;
}

export function Composer(p: ComposerProps) {
  const { clearOnSend = true } = p;
  const [text, setText] = useState(p.initialText ?? "");
  const [mentions, setMentions] = useState<MentionPick[]>(p.initialMentions ?? []);
  const [caret, setCaret] = useState(text.length);
  const [error, setError] = useState<string | null>(p.initialError ?? null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [focused, setFocused] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const placeCaret = useRef<number | null>(null);
  const live = useRef(true);
  const listId = useId();
  const errId = useId();
  const list = useMentionList(text, caret);
  useEffect(() => () => void (live.current = false), []);
  useEffect(() => {
    if (p.autoFocus) area.current?.focus({ preventScroll: true });
  }, [p.autoFocus]);
  const open = !p.collapsed || focused || !!text || !!error;
  useLayoutEffect(() => {
    autosize(area.current);
    const at = placeCaret.current;
    if (at === null || !area.current) return;
    placeCaret.current = null;
    area.current.setSelectionRange(at, at);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [text, open]);

  const pick = (who: Principal) => {
    // A mention names a person by id alone (API.md §8): a row without one can't be mentioned.
    const id = personId(who);
    if (!list.mq || !id) return;
    list.dismiss();
    const insert = `@${who.label} `;
    const next = text.slice(0, list.mq.start) + insert + text.slice(caret);
    const at = list.mq.start + insert.length;
    setText(next);
    setCaret(at);
    placeCaret.current = at;
    setMentions((ms) => (ms.some((m) => m.id === id) ? ms : [...ms, { id, label: who.label }]));
  };

  const reset = () => {
    setText("");
    setMentions([]);
    setCaret(0);
  };

  const send = async () => {
    if (!text.trim() || busy) return;
    const d: ComposerDraft = { text, mentions, body: textToBody(text, mentions) };
    setError(null);
    setSaved(false);
    if (clearOnSend) reset();
    else setBusy(true);
    try {
      await p.onSubmit(d);
    } catch (e) {
      if (!live.current) return;
      // Stored, only its audit entry isn't (docs_write_unaudited): nothing to send again, so the box stays empty.
      if (isSaved(e)) return void (reset(), setError(null), setSaved(true));
      if (clearOnSend) restore(d);
      setError(errorWords(e));
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const restore = (d: ComposerDraft) => {
    setText((t) => t || d.text);
    setMentions((m) => (m.length ? m : d.mentions));
  };

  const cancel = () => {
    reset();
    setError(null);
    area.current?.blur();
    p.onCancel?.();
  };

  const onListKey = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    const n = list.hits.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") list.setActive((list.active + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
    else if ((e.key === "Enter" && !e.metaKey && !e.ctrlKey) || e.key === "Tab") {
      const hit = list.hits[list.active];
      if (hit) pick(hit);
    }
    else if (e.key === "Escape") list.dismiss();
    else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (list.open && onListKey(e)) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void send();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancel();
    }
  };

  const activeId = list.open ? `${listId}-${list.active}` : undefined;
  return (
    <div className={cx("cm-composer", open && "open", p.className)}>
      <div className="cm-field">
        <textarea
          ref={area}
          className="field cm-input"
          rows={open ? 2 : 1}
          value={text}
          placeholder={p.placeholder}
          aria-label={p.label}
          aria-autocomplete="list"
          aria-controls={list.open ? listId : undefined}
          aria-activedescendant={activeId}
          aria-describedby={error ? errId : undefined}
          readOnly={busy}
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={onKeyDown}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        />
        {list.open && <MentionList id={listId} hits={list.hits} active={list.active} onPick={pick} onHover={list.setActive} />}
      </div>
      {saved && !error && <p className="cm-saved" role="status">Your comment was saved.</p>}
      {error && (
        <p className="cm-error" id={errId} role="alert">
          <AlertCircle size={13} aria-hidden />
          <span>{error}</span>
        </p>
      )}
      {open && (
        <div className="cm-composer-actions">
          <span className="cm-hint">{keys("mod+enter")} to send</span>
          <button type="button" className="btn ghost" onMouseDown={(e) => e.preventDefault()} onClick={cancel}>Cancel</button>
          <button type="button" className="btn primary" disabled={!text.trim() || busy} onMouseDown={(e) => e.preventDefault()} onClick={() => void send()}>
            {busy ? "Saving…" : p.submitLabel}
          </button>
        </div>
      )}
    </div>
  );
}

function MentionList({ id, hits, active, onPick, onHover }: { id: string; hits: Principal[]; active: number; onPick(p: Principal): void; onHover(i: number): void }) {
  return (
    <ul className="cm-mentions" id={id} role="listbox" aria-label="People">
      {hits.map((h, i) => (
        <li
          key={h.principal}
          id={`${id}-${i}`}
          role="option"
          aria-selected={i === active}
          className={cx("cm-mention-opt", i === active && "on")}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => onHover(i)}
          onClick={() => onPick(h)}
        >
          <Avatar person={{ name: h.label, email: h.value ?? h.sublabel ?? "", avatar_url: h.avatar_url }} size={20} />
          <span className="cm-mention-name">{h.label}</span>
          {h.sublabel && <span className="cm-mention-sub">{h.sublabel}</span>}
        </li>
      ))}
    </ul>
  );
}
