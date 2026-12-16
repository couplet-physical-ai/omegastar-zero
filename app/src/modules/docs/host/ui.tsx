// The dialog, drawer, confirm and button the Docs views were written against, ported from the Folio primitives
// onto the app tokens. Every modal is role="dialog" aria-modal, labelled by its title, traps Tab, closes on Escape
// or a scrim click, and gives focus back to what had it on close.

import { forwardRef, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { Form, FormField, type FormApi, type FormValues, SubmitButton } from "../../../ui";

const cx = (...c: (string | false | null | undefined)[]): string => c.filter(Boolean).join(" ");

export type ButtonVariant = "default" | "primary" | "ghost" | "danger";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  /** Shows a spinner, sets aria-busy and blocks clicks. */
  pending?: boolean;
  icon?: ReactNode;
  size?: "sm" | "md";
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "default", pending, icon, size = "md", className, children, disabled, type = "button", ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cx("ui-btn", variant !== "default" && `ui-btn--${variant}`, size === "sm" && "ui-btn--sm", className)}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      {...rest}
    >
      {pending ? <span className="docs-spin" aria-hidden /> : icon && <span className="docs-btn-icon" aria-hidden>{icon}</span>}
      {children}
    </button>
  );
});

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.hasAttribute("inert") && el.getAttribute("aria-hidden") !== "true");
}

/** Tab and Shift+Tab wrap inside `root`. */
function wrapTab(e: KeyboardEvent, root: HTMLElement) {
  const els = focusables(root);
  const first = els[0];
  const last = els.at(-1);
  if (!first || !last) return void e.preventDefault();
  const active = document.activeElement;
  if (e.shiftKey && (active === first || !root.contains(active))) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (active === last || !root.contains(active))) {
    e.preventDefault();
    first.focus();
  }
}

/** Open traps, innermost last. */
const traps: HTMLElement[] = [];
const isStray = () => !document.activeElement || document.activeElement === document.body;
const isShown = (el: HTMLElement) => (el as { checkVisibility?: () => boolean }).checkVisibility?.() !== false;

/** While mounted, focus is inside `root` (its `[data-autofocus]`, else its first control), Tab stays inside, Escape
 * calls `onEscape`, and on unmount focus returns to what had it before. */
export function useFocusTrap(root: RefObject<HTMLElement | null>, onEscape: () => void): void {
  const esc = useRef(onEscape);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  esc.current = onEscape;
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const before = document.activeElement as HTMLElement | null;
    const target = el.querySelector<HTMLElement>("[data-autofocus]") ?? focusables(el)[0] ?? el;
    target.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        esc.current();
      } else if (e.key === "Tab") wrapTab(e, el);
    };
    // A control that disables or unmounts drops focus to the body; the topmost trap still answers its keys.
    const stray = (e: KeyboardEvent) => isStray() && traps.at(-1) === el && isShown(el) && onKey(e);
    traps.push(el);
    el.addEventListener("keydown", onKey);
    document.addEventListener("keydown", stray);
    return () => {
      traps.splice(traps.indexOf(el), 1);
      document.removeEventListener("keydown", stray);
      el.removeEventListener("keydown", onKey);
      if (before && document.contains(before)) before.focus();
    };
  }, [root]);
}

interface ModalProps {
  open: boolean;
  title: ReactNode;
  onClose(): void;
  children?: ReactNode;
  /** Buttons along the bottom edge. */
  footer?: ReactNode;
  className?: string;
  /** "alertdialog" for confirmations. */
  role?: "dialog" | "alertdialog";
}

function Surface({ title, onClose, children, footer, className, role = "dialog", variant, description }: Omit<ModalProps, "open"> & { variant: "drawer" | "dialog"; description?: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  useFocusTrap(panel, onClose);
  return (
    <div className={cx("osui-scrim", `osui-scrim-${variant}`)} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={panel}
        role={role}
        aria-modal="true"
        aria-labelledby={`${id}-t`}
        aria-describedby={description ? `${id}-d` : undefined}
        tabIndex={-1}
        className={cx(`osui-${variant}`, className)}
      >
        <div className="osui-modal-head">
          <h2 id={`${id}-t`} className="osui-modal-title">
            {title}
          </h2>
          <button type="button" className="ui-btn ui-btn--ghost ui-btn--icon ui-btn--sm" aria-label="Close" title="Close" onClick={onClose}>
            <X size={16} aria-hidden />
          </button>
        </div>
        <div className="osui-modal-body">
          {description && (
            <p id={`${id}-d`} className="osui-modal-desc">
              {description}
            </p>
          )}
          {children}
        </div>
        {footer && <div className="osui-modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

const portal = (node: ReactNode) => (typeof document === "undefined" ? null : createPortal(node, document.body));

/** A side sheet from the right edge. */
export function Drawer({ open, ...rest }: ModalProps) {
  return open ? portal(<Surface {...rest} variant="drawer" />) : null;
}

/** A centred dialog; `description` is read with the title. */
export function Dialog({ open, ...rest }: ModalProps & { description?: ReactNode }) {
  return open ? portal(<Surface {...rest} variant="dialog" />) : null;
}

export interface ConfirmDialogProps {
  open: boolean;
  title: ReactNode;
  message: ReactNode;
  confirmLabel?: ReactNode;
  cancelLabel?: ReactNode;
  /** "danger" draws the confirm button as destructive. */
  tone?: "default" | "danger";
  /** May be async: the button shows pending, and a thrown error is shown in the dialog. */
  onConfirm(): void | Promise<void>;
  onCancel(): void;
}

const errorWords = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));

/** Asks once, with Cancel focused first so Enter never destroys by accident. */
export function ConfirmDialog({ open, title, message, confirmLabel = "Confirm", cancelLabel = "Cancel", tone = "default", onConfirm, onCancel }: ConfirmDialogProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setPending(true);
    setError(null);
    try {
      await onConfirm();
    } catch (e) {
      setError(errorWords(e));
    } finally {
      setPending(false);
    }
  };
  return (
    <Dialog
      open={open}
      title={title}
      onClose={onCancel}
      role="alertdialog"
      footer={
        <>
          <Button onClick={onCancel} data-autofocus>
            {cancelLabel}
          </Button>
          <Button variant={tone === "danger" ? "danger" : "primary"} pending={pending} onClick={() => void confirm()}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="osui-modal-desc">{message}</div>
      {error ? (
        <p className="docs-confirm-error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}

type AnyForm = FormApi<FormValues>;

export interface FieldProps {
  /** The form field it shows: inside `<Form>`, or with `form`. */
  name: string;
  label: ReactNode;
  hint?: ReactNode;
  placeholder?: string;
  type?: "text" | "textarea" | "select";
  options?: readonly { value: string; label: string }[];
  rows?: number;
  className?: string;
  /** First in the dialog's focus order (its focus trap reads data-autofocus). */
  autoFocus?: boolean;
  /** A datalist of suggestions. */
  list?: string;
  /** What typing keeps: a key field keeps capitals and digits only. */
  clean?(value: string): string;
  /** Takes the change instead of the field, for a value that moves others too (a name that suggests a key). */
  onValue?(value: string): void;
  form?: FormApi<never> | AnyForm;
}

const textOf = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : "");

/** A labelled field of a shared form, drawn the Docs way; its value, rule, hint and error come from the form. */
export function Field({ name, label, hint, placeholder, type = "text", options = [], rows, className, autoFocus, list, clean, onValue, form }: FieldProps) {
  return (
    <FormField name={name} label={label} hint={hint} className={className} form={form}>
      {(f) => {
        const change = (v: string) => {
          const next = clean ? clean(v) : v;
          if (onValue) onValue(next);
          else f.onChange(next);
        };
        const common = {
          id: f.id,
          name: f.name,
          value: textOf(f.value),
          onBlur: f.onBlur,
          "aria-invalid": f.error ? (true as const) : undefined,
          "aria-describedby": f.describedBy,
          "aria-required": f.required ? (true as const) : undefined,
          "data-autofocus": autoFocus ? "" : undefined,
        };
        if (type === "select") {
          return (
            <select className="ui-select" {...common} onChange={(e) => change(e.target.value)}>
              {options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          );
        }
        if (type === "textarea") return <textarea className="ui-input ui-textarea" rows={rows} placeholder={placeholder} maxLength={f.maxLength} {...common} onChange={(e) => change(e.target.value)} />;
        return <input className="ui-input" type="text" placeholder={placeholder} maxLength={f.maxLength} list={list} {...common} onChange={(e) => change(e.target.value)} />;
      }}
    </FormField>
  );
}

export interface FormDialogProps<V extends FormValues> {
  form: FormApi<V>;
  title: ReactNode;
  /** The submit button's words; null for none (nothing may be sent from here). */
  submit: ReactNode | null;
  /** Escape, the close button or the scrim: the draft stays for next time. Cancel discards it first. */
  onClose(): void;
  children?: ReactNode;
  className?: string;
  formClassName?: string;
  /** More footer buttons, before Cancel. */
  actions?: ReactNode;
  tone?: "primary" | "danger";
  submitDisabled?: boolean;
  role?: "dialog" | "alertdialog";
  open?: boolean;
  description?: ReactNode;
  /** Below the form, outside it: actions of their own (archive, delete). */
  after?: ReactNode;
}

/** A Docs dialog holding one shared form: Cancel (which discards the draft) and submit along the bottom. */
export function FormDialog<V extends FormValues>({ form, title, submit, onClose, children, className, formClassName, actions, tone = "primary", submitDisabled, role, open = true, description, after }: FormDialogProps<V>) {
  const any = form as unknown as AnyForm;
  const footer = (
    <>
      {actions}
      <Button
        onClick={() => {
          form.discard();
          onClose();
        }}
        disabled={form.submitting}
      >
        Cancel
      </Button>
      {submit !== null && (
        <SubmitButton form={any} variant={tone} disabled={submitDisabled}>
          {submit}
        </SubmitButton>
      )}
    </>
  );
  return (
    <Dialog open={open} title={title} onClose={onClose} footer={footer} className={className} role={role} description={description}>
      <Form form={any} className={formClassName}>
        {children}
      </Form>
      {after}
    </Dialog>
  );
}
