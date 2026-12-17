// Ask a page's owners for access: the no-access page state and read-only levels use it. The server always says
// "requested" (no existence leak), so the confirmation is the same for every page id.

import { useEffect, useState, type KeyboardEvent } from "react";
import { type FieldBinding, fieldAria, FieldError, FieldGroup, FieldLabel, FormDialog, formKey, useForm } from "../../../../ui";
import { Check } from "lucide-react";
import { docs } from "../../data/store";
import { asConnectError, withWords } from "../../host/connect";
import { requestNote } from "../../rules";
import type { Level } from "../../data/types";
import { refusal, type Refusal } from "./access";
import { LevelSelect, RefusalLine } from "./parts";
import { rank } from "./summary";
import "./share.css";

const ASKABLE = ["view", "comment", "edit"] as const satisfies readonly Level[];
type Askable = (typeof ASKABLE)[number];

export interface RequestAccessProps {
  pageId: string;
  /** What you have now (null: nothing): only higher levels are offered, the highest by default. */
  current?: Level | null;
  onDone?(): void;
  /** Opened by a click (Ask for edit access): focus moves to the level. */
  autoFocus?: boolean;
  className?: string;
}

interface AskValues {
  level: Askable;
  message: string;
}

/** Asks before taking back a pending request; the server answers the same whether or not there was one. */
function WithdrawRequest({ pageId, onClose, onWithdrawn }: { pageId: string; onClose(): void; onWithdrawn(): void }) {
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => docs().withdrawRequest(pageId),
    onSuccess: () => (onClose(), onWithdrawn()),
  });
  return (
    <FormDialog
      danger
      form={form}
      title="Withdraw your request?"
      description="The page's owners won't see it any more. You can ask again later."
      submit="Withdraw request"
      onClose={onClose}
    />
  );
}

export function RequestAccess({ pageId, current = null, onDone, autoFocus, className }: RequestAccessProps) {
  const options = ASKABLE.filter((l) => !current || rank(l) > rank(current));
  const [sent, setSent] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [withdrawn, setWithdrawn] = useState(false);
  // The refusal as the Share dialog words it (title and hint); the form holds the failure itself.
  const [said, setSaid] = useState<Refusal | null>(null);
  const form = useForm({
    formKey: formKey("docs", "access-request", pageId),
    initial: { level: current ? (options.at(-1) ?? "edit") : "view", message: "" } as AskValues,
    rules: { level: { label: "Access to ask for", required: true }, message: { ...requestNote, label: "Note for the page's owners" } },
    serverCodes: { bad_request: "message" },
    onSubmit: async ({ level, message }: AskValues) => {
      const note = message.trim();
      setSaid(null);
      try {
        await docs().requestAccess(pageId, { level, ...(note ? { message: note } : {}) });
      } catch (e) {
        // A refused note: the server's words go under the note, without the Share dialog's hint.
        if (asConnectError(e).code === "bad_request") throw withWords(e, asConnectError(e).message);
        const r = refusal(e);
        setSaid(r);
        throw withWords(e, `${r.title} ${r.hint}`);
      }
    },
    onSuccess: () => (setSent(true), setWithdrawn(false), onDone?.()),
  });
  const levelId = form.field("level").id;
  const note = form.input("message");
  const noteField = form.field("message") as FieldBinding;
  useEffect(() => {
    if (autoFocus) document.getElementById(levelId)?.focus();
  }, [autoFocus, levelId]);
  if (sent) {
    return (
      <div className={`dx-ask-sent ${className ?? ""}`}>
        <p className="dx-ask-done" role="status">
          <Check size={14} aria-hidden />
          Asked. The page's owners will see your request.
        </p>
        <button type="button" className="btn" onClick={() => setWithdrawing(true)}>
          Withdraw request
        </button>
        {withdrawing && <WithdrawRequest pageId={pageId} onClose={() => setWithdrawing(false)} onWithdrawn={() => (setSent(false), setWithdrawn(true))} />}
      </div>
    );
  }
  if (!options.length) return null;
  const submitKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // oxlint-disable-next-line eslint/no-unused-expressions -- an expression kept for its side effect, as in the Folio source
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.preventDefault(), void form.submit());
  };
  const problem = form.message ? (said ?? { title: form.message, hint: "" }) : null;
  return (
    <form {...form.formProps} className={`dx-ask ${className ?? ""}`} aria-label="Ask for access">
      <FieldGroup form={form} name="level" label="Ask for" className="dx-ask-row">
        {(level) => <LevelSelect id={level.id} value={level.value as Askable} levels={options} label="Access to ask for" onChange={(l) => level.onChange(l as Askable)} {...fieldAria(level)} />}
      </FieldGroup>
      <div className="dx-ask-field">
        <FieldLabel field={noteField}>Note for the page's owners</FieldLabel>
        <textarea className="field dx-ask-note" rows={2} placeholder="Add a note for the owners" {...note} onKeyDown={submitKey} />
        <FieldError field={noteField} />
      </div>
      <RefusalLine refusal={problem} />
      {withdrawn && !problem && (
        <p className="dx-ask-done" role="status">
          Request withdrawn.
        </p>
      )}
      <div className="dx-ask-actions">
        <button type="submit" className="btn primary" disabled={form.submitting}>
          {form.submitting ? "Sending…" : "Send request"}
        </button>
      </div>
    </form>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
