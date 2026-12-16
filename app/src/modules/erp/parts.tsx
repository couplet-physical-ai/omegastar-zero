import { type ReactNode, type SyntheticEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { ApiError } from "../../api/client";
import { Button, type Creator, Dialog, StatusDot, type Tone, useCreateEntry } from "../../ui";
import type { DocState } from "./types";

/** The person's locale for numbers, money and dates. */
export const locale = (): string | undefined => (typeof navigator === "undefined" ? undefined : navigator.language || undefined);

/** Marks the control a dialog focuses when it opens; see `useDialogFocus`. */
export const AUTOFOCUS = { "data-erp-autofocus": "" } as const;

/** Once a dialog opens, focuses its control marked with `AUTOFOCUS` (or matching `selector`) instead of the close button. */
export function useDialogFocus(selector = "[data-erp-autofocus]"): void {
  useEffect(() => {
    const marked = document.querySelectorAll<HTMLElement>(`dialog[open] ${selector}`);
    marked[marked.length - 1]?.focus();
  }, [selector]);
}

/** For a dialog that mounts open and unmounts to close: gives focus back to what had it before. */
export function useReturnFocus(): void {
  useLayoutEffect(() => {
    const origin = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      setTimeout(() => {
        const now = document.activeElement;
        const free = !now || now === document.body || !now.isConnected;
        if (free && origin?.isConnected && !document.querySelector("dialog[open]")) origin.focus();
      });
    };
  }, []);
}

interface StatusSource {
  state?: DocState;
  status?: string;
  workflow_state?: string | null;
}

/** The word and tone a document's status shows. */
export function statusOf(doc: StatusSource): { label: string; tone: Tone } {
  if (doc.state === "draft" && doc.workflow_state === "Pending") return { label: "Awaiting approval", tone: "warn" };
  if (doc.state === "draft" && doc.workflow_state === "Rejected") return { label: "Rejected", tone: "error" };
  if (doc.state === "draft") return { label: "Draft", tone: "neutral" };
  if (doc.state === "cancelled") return { label: "Cancelled", tone: "neutral" };
  const status = doc.status ?? "";
  const tones: Record<string, Tone> = {
    Paid: "ok",
    Completed: "ok",
    Submitted: "ok",
    Unpaid: "warn",
    "Partly Paid": "warn",
    Overdue: "error",
    "To Receive and Bill": "info",
    "To Receive": "info",
    "To Bill": "info",
    Return: "neutral",
  };
  return { label: status || "Submitted", tone: tones[status] ?? "neutral" };
}

export function Status({ doc }: { doc: StatusSource }) {
  const { label, tone } = statusOf(doc);
  return <StatusDot tone={tone} label={label} />;
}

export function KeyValues({ rows }: { rows: ReadonlyArray<[string, ReactNode]> }) {
  const shown = rows.filter(([, value]) => value !== null && value !== undefined && value !== "");
  return (
    <dl className="erp-kv">
      {shown.map(([key, value]) => (
        <div key={key} className="erp-kv__row">
          <dt>{key}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The message to show for a failed call, in plain words. */
export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return `${error.message || "Your ERP role does not allow this."}`;
    if (error.code === "network_error") return "The server could not be reached. Check the connection and try again.";
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export interface ConfirmProps {
  title: string;
  children: ReactNode;
  confirm: string;
  /** The way out that changes nothing, such as "Keep draft". */
  back: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

/**
 * Asks before something that posts to the books; the safe choice has focus, Escape backs out.
 * Mount it to open it and unmount it to close it.
 */
export function Confirm({ title, children, confirm, back, danger = false, onConfirm, onClose }: ConfirmProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useReturnFocus();
  useDialogFocus();
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={busy ? () => undefined : onClose}
      title={title}
      footer={
        <>
          <Button {...AUTOFOCUS} onClick={onClose} disabled={busy}>
            {back}
          </Button>
          <Button variant={danger ? "danger" : "primary"} busy={busy} onClick={() => void run()}>
            {confirm}
          </Button>
        </>
      }
    >
      <div className="erp-confirm">{children}</div>
      {error ? (
        <p className="erp-form-error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}

/** A dialog's cancel (Escape) bubbles through React to the dialog the lookup sits in, which would close as well. */
const KEEP_OUTER_DIALOG = { onCancel: (event: SyntheticEvent) => event.stopPropagation() };

export interface LookupOption {
  id: string;
  label: string;
  detail?: string;
}

export interface LookupProps {
  id: string;
  name?: string;
  value: LookupOption | null;
  onChange: (value: LookupOption | null) => void;
  search: (query: string) => Promise<LookupOption[]>;
  placeholder?: string;
  invalid?: boolean;
  describedBy?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  /** Ends the list with "Add new …" for people who may create one; the created one is picked. */
  create?: Creator<LookupOption>;
  "aria-label"?: string;
}

/**
 * A search-as-you-type picker for suppliers, customers, items and documents. The arrow keys move,
 * Enter or Tab picks, Escape closes the list and then puts back the last pick. With `create`, the
 * last entry opens a small form that adds one, starting from what was typed.
 */
export function Lookup({ id, name, value, onChange, search, placeholder, invalid, describedBy, disabled, autoFocus, create, ...aria }: LookupProps) {
  const [typed, setTyped] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<LookupOption[]>([]);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  const listId = useId();
  const round = useRef(0);
  const entry = useCreateEntry(create, (created: LookupOption) => {
    setTyped(null);
    onChange(created);
  });
  const shown = value?.label ?? "";
  const text = typed ?? shown;
  const offerCreate = entry.allowed && !loading;
  const count = options.length + (offerCreate ? 1 : 0);

  const show = (query: string) => {
    const mine = ++round.current;
    setOpen(true);
    setLoading(true);
    setTimeout(() => {
      if (mine !== round.current) return;
      search(query).then(
        (found) => {
          if (mine !== round.current) return;
          setOptions(found);
          setActive(0);
          setLoading(false);
        },
        () => {
          if (mine !== round.current) return;
          setOptions([]);
          setActive(0);
          setLoading(false);
        },
      );
    }, 120);
  };

  const close = () => {
    setOpen(false);
    round.current += 1;
    setLoading(false);
  };

  const pick = (option: LookupOption) => {
    onChange(option);
    setTyped(null);
    close();
  };

  const startCreate = () => {
    const from = (typed ?? "").trim();
    close();
    entry.start(from);
  };

  const optionId = (index: number) => `${listId}-${index}`;
  const current = open ? options[active] : undefined;
  const onCreate = open && offerCreate && active === options.length;

  return (
    <div className="erp-lookup">
      <input
        id={id}
        name={name}
        className="ui-input"
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={current || onCreate ? optionId(active) : undefined}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        autoComplete="off"
        placeholder={placeholder}
        value={text}
        disabled={disabled}
        {...(autoFocus ? AUTOFOCUS : {})}
        {...aria}
        onChange={(event) => {
          const next = event.target.value;
          setTyped(next);
          if (!next && value) onChange(null);
          show(next);
        }}
        onFocus={(event) => event.currentTarget.select()}
        onBlur={() => {
          close();
          setTyped(null);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) {
              show(typed ?? "");
              return;
            }
            if (!count) return;
            const step = event.key === "ArrowDown" ? 1 : -1;
            setActive((at) => (at + step + count) % count);
          } else if (event.key === "Enter") {
            if (current) {
              event.preventDefault();
              pick(current);
            } else if (onCreate) {
              event.preventDefault();
              startCreate();
            }
          } else if (event.key === "Tab") {
            if (current && typed) pick(current);
          } else if (event.key === "Escape") {
            if (open) {
              event.preventDefault();
              event.stopPropagation();
              close();
            } else if (typed !== null) {
              event.preventDefault();
              event.stopPropagation();
              setTyped(null);
            }
          }
        }}
      />
      {open ? (
        <ul className="erp-lookup__list" role="listbox" id={listId} aria-label={aria["aria-label"] ?? placeholder}>
          {options.map((option, index) => (
            <li
              key={option.id}
              id={optionId(index)}
              role="option"
              aria-selected={index === active}
              className="erp-lookup__option"
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActive(index)}
              onClick={() => pick(option)}
            >
              <span className="erp-lookup__label">{option.label}</span>
              {option.detail ? <span className="erp-lookup__detail">{option.detail}</span> : null}
            </li>
          ))}
          {!options.length ? (
            <li className="erp-lookup__none" role="presentation">
              {loading ? "Searching…" : "No matches"}
            </li>
          ) : null}
          {offerCreate ? (
            <li
              id={optionId(options.length)}
              role="option"
              aria-selected={active === options.length}
              className="erp-lookup__option erp-lookup__create"
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActive(options.length)}
              onClick={startCreate}
            >
              <span className="erp-lookup__label">{entry.label}</span>
            </li>
          ) : null}
        </ul>
      ) : null}
      <span {...KEEP_OUTER_DIALOG}>{entry.dialog}</span>
    </div>
  );
}
