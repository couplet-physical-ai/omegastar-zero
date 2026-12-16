// The comment box: the app's MentionInput (typing @ offers people: ↑ ↓, Enter or Tab picks), ⌘/Ctrl+Enter sends,
// Escape cancels. Sending clears it at once (optimistic); a refusal puts the text back with the server's hint.
// People come from the Docs principals op, so a mention names someone the Docs server knows.

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { AlertCircle } from "lucide-react";
import { MentionInput } from "../../../../../ui/people";
import { mentionMarkup, parseMentions } from "../../../../../ui/mentions";
import type { PeopleSource, PersonRef } from "../../../../../ui/peopleSearch";
import { keys } from "../../../host/human";
import { docs } from "../../../data/store";
import { personId } from "../../../data/people";
import { textToBody, type MentionPick, type PMNode } from "./body";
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

/** People for the @ menu: the Docs directory's people, each with an id (a mention names a person by id alone). */
const docsPeople: PeopleSource = async (q) => {
  const r = await docs().principals(q, "person");
  const out: PersonRef[] = [];
  for (const p of r.items) {
    const id = p.kind === "person" ? personId(p) : null;
    if (id) out.push({ id, name: p.label, email: p.value ?? p.sublabel?.split(" · ")[0] ?? "", photo_url: p.avatar_url ?? "", title: null });
  }
  return out.slice(0, MAX_HITS);
};

/** Text with its picked mentions as the input's markup (`@[Name](person:id)`). */
function toMarkup(text: string, mentions: MentionPick[]): string {
  let out = text;
  for (const m of mentions) out = out.replace(`@${m.label}`, mentionMarkup({ kind: "person", id: m.id, label: m.label }));
  return out;
}

/** What was typed, as the API takes it: the text, the people it names, the body with mention nodes. */
function draftOf(markup: string): ComposerDraft {
  const { text, mentions } = parseMentions(markup);
  const picks: MentionPick[] = [];
  for (const m of mentions) if (m.kind === "person" && !picks.some((x) => x.id === m.id)) picks.push({ id: m.id, label: m.label });
  return { text, mentions: picks, body: textToBody(text, picks) };
}

function autosize(el: HTMLTextAreaElement | null | undefined) {
  if (!el) return;
  el.style.height = "auto";
  if (el.scrollHeight > 0) el.style.height = `${Math.min(el.scrollHeight + 2, 240)}px`;
}

export function Composer(p: ComposerProps) {
  const { clearOnSend = true } = p;
  const [markup, setMarkup] = useState(() => toMarkup(p.initialText ?? "", p.initialMentions ?? []));
  const [error, setError] = useState<string | null>(p.initialError ?? null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [focused, setFocused] = useState(false);
  const field = useRef<HTMLDivElement>(null);
  const live = useRef(true);
  const errId = useId();
  const text = parseMentions(markup).text;
  const area = () => field.current?.querySelector("textarea");
  useEffect(() => () => void (live.current = false), []);
  useEffect(() => {
    if (p.autoFocus) field.current?.querySelector("textarea")?.focus({ preventScroll: true });
  }, [p.autoFocus]);
  const open = !p.collapsed || focused || !!text || !!error;
  // Every render: the box grows with its text and with the rows it opens to.
  useLayoutEffect(() => autosize(field.current?.querySelector("textarea")));

  const send = async () => {
    if (!text.trim() || busy) return;
    const was = markup;
    const d = draftOf(markup);
    setError(null);
    setSaved(false);
    if (clearOnSend) setMarkup("");
    else setBusy(true);
    try {
      await p.onSubmit(d);
    } catch (e) {
      if (!live.current) return;
      // Stored, only its audit entry isn't (docs_write_unaudited): nothing to send again, so the box stays empty.
      if (isSaved(e)) return void (setMarkup(""), setError(null), setSaved(true));
      if (clearOnSend) setMarkup((m) => m || was);
      setError(errorWords(e));
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const cancel = () => {
    setMarkup("");
    setError(null);
    area()?.blur();
    p.onCancel?.();
  };

  // The @ menu handles its own keys first (MentionInput stops them); what reaches here is the box's.
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void send();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancel();
    }
  };

  return (
    <div className={cx("cm-composer", open && "open", p.className)}>
      <div className="cm-field" ref={field}>
        <MentionInput
          className="field cm-input"
          rows={open ? 2 : 1}
          value={markup}
          onChange={setMarkup}
          source={docsPeople}
          placeholder={p.placeholder}
          aria-label={p.label}
          aria-describedby={error ? errId : undefined}
          readOnly={busy}
          onKeyDown={onKeyDown}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        />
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
