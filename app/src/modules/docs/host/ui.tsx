// The dialog, drawer, confirm and button the Docs views were written against, ported from the Folio primitives
// onto the app tokens. Every modal is role="dialog" aria-modal, labelled by its title, traps Tab, closes on Escape
// or a scrim click, and gives focus back to what had it on close.

import { forwardRef, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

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

type FieldProps = {
  label: ReactNode;
  value: string;
  onChange(v: string): void;
  hint?: ReactNode;
  error?: ReactNode;
  required?: boolean;
  placeholder?: string;
  maxLength?: number;
  type?: "text" | "textarea" | "select";
  options?: readonly { value: string; label: string }[];
  rows?: number;
  id?: string;
  className?: string;
  autoFocus?: boolean;
};

/** A labelled text field. */
export function Field({ label, value, onChange, hint, error, required, placeholder, maxLength, type = "text", rows, id: given, className, autoFocus, options = [] }: FieldProps) {
  const auto = useId();
  const id = given ?? `f${auto}`;
  const hintId = hint ? `${id}-hint` : undefined;
  const errId = error ? `${id}-error` : undefined;
  const common = {
    id,
    value,
    required,
    placeholder,
    maxLength,
    autoFocus,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": [hintId, errId].filter(Boolean).join(" ") || undefined,
  };
  return (
    <div className={["ui-field", className].filter(Boolean).join(" ")}>
      <label className="ui-field__label" htmlFor={id}>
        {label}
        {required ? <span aria-hidden> *</span> : null}
      </label>
      {type === "select" ? (
        <select className="ui-select" id={id} value={value} required={required} onChange={(e) => onChange(e.target.value)}>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      ) : type === "textarea" ? (
        <textarea className="ui-input ui-textarea" rows={rows} {...common} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <input className="ui-input" type="text" {...common} onChange={(e) => onChange(e.target.value)} />
      )}
      {error ? (
        <span className="ui-field__error" id={errId} role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="ui-field__hint" id={hintId}>
          {hint}
        </span>
      ) : null}
    </div>
  );
}
