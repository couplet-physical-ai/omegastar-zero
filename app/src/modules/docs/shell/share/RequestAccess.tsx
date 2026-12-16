// Ask a page's owners for access: the no-access page state and read-only levels use it. The server always says
// "requested" (no existence leak), so the confirmation is the same for every page id.

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check } from "lucide-react";
import { docs } from "../../data/store";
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

export function RequestAccess({ pageId, current = null, onDone, autoFocus, className }: RequestAccessProps) {
  const options = ASKABLE.filter((l) => !current || rank(l) > rank(current));
  const [level, setLevel] = useState<Askable>(current ? (options.at(-1) ?? "edit") : "view");
  const [message, setMessage] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [problem, setProblem] = useState<Refusal | null>(null);
  const form = useRef<HTMLFormElement | null>(null);
  useEffect(() => {
    if (autoFocus) form.current?.querySelector("select")?.focus();
  }, [autoFocus]);
  if (state === "sent") {
    return (
      <p className={`dx-ask-done ${className ?? ""}`} role="status">
        <Check size={14} aria-hidden />
        Asked. The page's owners will see your request.
      </p>
    );
  }
  if (!options.length) return null;
  const send = () => {
    if (state === "sending") return;
    setState("sending");
    setProblem(null);
    const note = message.trim();
    docs()
      .requestAccess(pageId, { level, ...(note ? { message: note } : {}) })
      .then(
        () => (setState("sent"), onDone?.()),
        (e) => (setState("idle"), setProblem(refusal(e))),
      );
  };
  const submitKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // oxlint-disable-next-line eslint/no-unused-expressions -- an expression kept for its side effect, as in the Folio source
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.preventDefault(), send());
  };
  return (
    <form
      ref={form}
      className={`dx-ask ${className ?? ""}`}
      aria-label="Ask for access"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <div className="dx-ask-row">
        <span className="dx-ask-label" aria-hidden>
          Ask for
        </span>
        <LevelSelect value={level} levels={options} label="Access to ask for" onChange={(l) => setLevel(l as Askable)} />
      </div>
      <textarea
        className="field dx-ask-note"
        rows={2}
        maxLength={500}
        aria-label="Note for the page's owners"
        placeholder="Add a note for the owners (optional)"
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        onKeyDown={submitKey}
      />
      <RefusalLine refusal={problem} />
      <div className="dx-ask-actions">
        <button type="submit" className="btn primary" disabled={state === "sending"}>
          {state === "sending" ? "Sending…" : "Send request"}
        </button>
      </div>
    </form>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
