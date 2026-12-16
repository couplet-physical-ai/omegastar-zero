import { type ReactNode, createContext, useContext, useState } from "react";

import { Button, Dialog, StatusDot, Textarea, initials } from "../../ui";
import { Icon } from "../../ui/Icon";
import { DOCUMENT_STATUS, RECIPIENT_STATUS, colorClass } from "./format";
import type { DocumentStatus, Info, RecipientStatus } from "./types";

export interface SignContextValue {
  info: Info;
  /** Bumps whenever something changed, here or on the server; screens load again when it does. */
  version: number;
  /** The documents the last live events named, newest last. */
  touched: readonly string[];
  /** Call after a change, so other screens and the tab counts reload. */
  changed: () => void;
}

export const SignContext = createContext<SignContextValue | null>(null);

export function useSign(): SignContextValue {
  const value = useContext(SignContext);
  if (!value) throw new Error("useSign outside the Sign page");
  return value;
}

export function DocStatus({ status }: { status: DocumentStatus }) {
  const meta = DOCUMENT_STATUS[status];
  return <StatusDot tone={meta.tone} label={meta.label} />;
}

export function PersonStatus({ status }: { status: RecipientStatus }) {
  const meta = RECIPIENT_STATUS[status];
  return <StatusDot tone={meta.tone} label={meta.label} />;
}

/** A recipient's initials in their colour; the name is beside it, so the chip is decoration. */
export function RecipientMark({ name, index }: { name: string; index: number }) {
  return (
    <span className={`sign-mark ${colorClass(index)}`} aria-hidden="true">
      {initials(name)}
    </span>
  );
}

export function Section({ title, actions, children, id }: { title: ReactNode; actions?: ReactNode; children: ReactNode; id: string }) {
  return (
    <section className="sign-card" aria-labelledby={id}>
      <div className="sign-card__head">
        <h2 className="sign-card__title" id={id}>
          {title}
        </h2>
        {actions ? <div className="sign-card__actions">{actions}</div> : null}
      </div>
      <div className="sign-card__body">{children}</div>
    </section>
  );
}

export function KeyValues({ rows }: { rows: ReadonlyArray<[string, ReactNode]> }) {
  return (
    <dl className="sign-kv">
      {rows.map(([key, value]) => (
        <div key={key} className="sign-kv__row">
          <dt>{key}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface ConfirmProps {
  title: string;
  children?: ReactNode;
  confirm: string;
  danger?: boolean;
  /** Asks for an optional reason, passed to `onConfirm`. */
  reason?: string;
  onConfirm: (reason: string) => Promise<void>;
  onClose: () => void;
}

/** A yes/no dialog that stays open with the error when the action fails. */
export function Confirm({ title, children, confirm, danger = false, reason, onConfirm, onClose }: ConfirmProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm(text.trim());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant={danger ? "danger" : "primary"} busy={busy} onClick={() => void run()}>
            {confirm}
          </Button>
        </>
      }
    >
      <div className="sign-stack">
        {children}
        {reason !== undefined ? (
          <label className="ui-field">
            <span className="ui-field__label">{reason}</span>
            <Textarea rows={3} value={text} onChange={(event) => setText(event.target.value)} />
          </label>
        ) : null}
        {error ? (
          <p className="sign-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

/** A small "Copy link" button whose accessible name says whose link it copies. */
export function CopyLink({ text, label, children = "Copy link" }: { text: string; label: string; children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="ui-btn ui-btn--sm"
      aria-label={copied ? `Copied: ${label.replace(/^Copy /, "")}` : label}
      disabled={!text}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(
          () => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
          },
          () => undefined,
        );
      }}
    >
      <Icon name={copied ? "check" : "copy"} size={14} />
      {copied ? "Copied" : children}
    </button>
  );
}

/** Saves bytes as a file through a temporary link. */
export function saveFile(bytes: Uint8Array, filename: string, type = "application/pdf"): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** A safe file name from a title. */
export const fileName = (title: string, suffix = ""): string => `${title.replace(/[\\/:*?"<>|]+/g, " ").trim() || "document"}${suffix}.pdf`;
