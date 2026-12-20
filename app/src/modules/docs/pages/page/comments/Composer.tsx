// The comment box: the app's MentionInput (typing @ offers people: ↑ ↓, Enter or Tab picks), ⌘/Ctrl+Enter sends,
// Escape cancels. Sending clears it at once (optimistic); a refusal puts the text back with the server's words.
// What is typed is kept per page and thread until it is posted, so a reload or a failed post loses nothing.
// People come from the Docs principals op, so a mention names someone the Docs server knows.
// A comment body keeps only people as mentions (contract/mentions.md), so the menu offers no other kinds.

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { type FieldBinding, FieldError, FormStatus, useForm } from "../../../../../ui";
import { MentionInput } from "../../../../../ui/people";
import { mentionMarkup, parseMentions } from "../../../../../ui/mentions";
import type { PeopleSource, PersonRef } from "../../../../../ui/peopleSearch";
import { keys } from "../../../host/human";
import { withWords } from "../../../host/connect";
import { docs } from "../../../data/store";
import { personId } from "../../../data/people";
import { commentBody, commentServerCodes, commentServerFields } from "../../../rules";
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
  /** Where the typed text is kept until it is posted: page and thread, as `formKey("docs", "comment", page, "reply", thread)`. */
  draftKey: string | null;
  label: string;
  placeholder: string;
  submitLabel: string;
  initialText?: string;
  initialMentions?: MentionPick[];
  initialError?: string | null;
  /** One quiet line until focused (replies, the page box). */
  collapsed?: boolean;
  autoFocus?: boolean;
  /** Edits keep the text until the server answers; new comments clear at once and come back if the post fails. */
  clearOnSend?: boolean;
  onSubmit(d: ComposerDraft): Promise<unknown> | void;
  onCancel?(): void;
  className?: string;
}

interface ComposerValues {
  /** The box's text, mentions as `@[Name](person:id)`. */
  body: string;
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
  const [saved, setSaved] = useState(false);
  const [focused, setFocused] = useState(false);
  const field = useRef<HTMLDivElement>(null);
  const form = useForm({
    formKey: p.draftKey,
    initial: { body: toMarkup(p.initialText ?? "", p.initialMentions ?? []) },
    rules: { body: commentBody },
    serverFields: commentServerFields,
    serverCodes: commentServerCodes,
    afterSuccess: "reset",
    onSubmit: async ({ body }: ComposerValues) => {
      setSaved(false);
      if (clearOnSend) form.set("body", "");
      try {
        await p.onSubmit(draftOf(body));
        return "posted" as const;
      } catch (e) {
        // Stored, only its audit entry isn't (docs_write_unaudited): nothing to send again, so the box stays empty.
        if (isSaved(e)) return "saved" as const;
        // The text comes back, unless a new comment was typed while this one was out.
        if (clearOnSend) form.patch((v) => (v.body ? {} : { body }));
        throw withWords(e, errorWords(e));
      }
    },
    onSuccess: (r) => setSaved(r === "saved"),
  });
  const bound = form.field("body");
  const text = parseMentions(bound.value).text;
  const busy = form.submitting && !clearOnSend;
  // The refusal of a post that unmounted this box (a new inline thread) shows when it comes back.
  const refused = useRef(p.initialError ?? null);
  useEffect(() => {
    const words = refused.current;
    if (!words) return;
    refused.current = null;
    form.fail(withWords(null, words));
  });
  useEffect(() => {
    if (p.autoFocus) field.current?.querySelector("textarea")?.focus({ preventScroll: true });
  }, [p.autoFocus]);
  const open = !p.collapsed || focused || !!text || !!form.message || !!bound.error || form.restored;
  // Every render: the box grows with its text and with the rows it opens to.
  useLayoutEffect(() => autosize(field.current?.querySelector("textarea")));

  const send = () => {
    if (text.trim()) void form.submit();
  };
  const cancel = () => {
    form.discard();
    setSaved(false);
    field.current?.querySelector("textarea")?.blur();
    p.onCancel?.();
  };

  // The @ menu handles its own keys first (MentionInput stops them); what reaches here is the box's.
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      send();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancel();
    }
  };

  return (
    <form {...form.formProps} className={cx("cm-composer", open && "open", p.className)}>
      <FormStatus form={form} summary="never" />
      <div className="cm-field" ref={field}>
        <MentionInput
          id={bound.id}
          name={bound.name}
          className="field cm-input"
          rows={open ? 2 : 1}
          value={bound.value}
          onChange={bound.onChange}
          source={docsPeople}
          kindSource={null}
          placeholder={p.placeholder}
          aria-label={p.label}
          aria-invalid={bound.error ? true : undefined}
          aria-describedby={bound.describedBy}
          aria-required={bound.required || undefined}
          readOnly={busy}
          onKeyDown={onKeyDown}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        />
      </div>
      {bound.error ? (
        <div className="cm-error">
          <FieldError field={bound as FieldBinding} />
        </div>
      ) : null}
      {saved && !form.message && <p className="cm-saved" role="status">Your comment was saved.</p>}
      {open && (
        <div className="cm-composer-actions">
          <span className="cm-hint">{keys("mod+enter")} to send</span>
          <button type="button" className="btn ghost" onMouseDown={(e) => e.preventDefault()} onClick={cancel}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!text.trim() || busy} onMouseDown={(e) => e.preventDefault()}>
            {busy ? "Saving…" : p.submitLabel}
          </button>
        </div>
      )}
    </form>
  );
}
