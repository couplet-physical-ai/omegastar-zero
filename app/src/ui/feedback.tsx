import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { createPortal } from "react-dom";

import { useAuthedSrc } from "../api/useAuthedSrc";
import { Icon, type IconName } from "./Icon";

export type Tone = "ok" | "warn" | "error" | "info" | "neutral";

export function Spinner({ size = 16, label = "Loading" }: { size?: number; label?: string }) {
  return <span className="ui-spinner" role="status" aria-label={label} style={{ width: size, height: size }} />;
}

/** A status: a small colored dot, and the word in the same color when `label` is given. */
export function StatusDot({ tone, label }: { tone: Tone; label?: ReactNode }) {
  return (
    <span className={`ui-status ui-tone--${tone}`}>
      <span className="ui-dot" aria-hidden="true" />
      {label}
    </span>
  );
}

export function Badge({ children, tone }: { children: ReactNode; tone?: Tone }) {
  return (
    <span className="ui-badge">
      {tone ? <span className={`ui-dot ui-tone--${tone}`} aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

/** A quiet filter chip; `pressed` marks it as on. */
export function Chip({
  children,
  pressed,
  onClick,
  icon,
}: {
  children: ReactNode;
  pressed?: boolean;
  onClick?: () => void;
  icon?: IconName;
}) {
  const inner = (
    <>
      {icon ? <Icon name={icon} size={13} /> : null}
      {children}
    </>
  );
  if (!onClick) return <span className="ui-chip">{inner}</span>;
  return (
    <button type="button" className="ui-chip" aria-pressed={pressed} onClick={onClick}>
      {inner}
    </button>
  );
}

/** A keyboard key, as in a shortcut hint. */
export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="ui-kbd">{children}</kbd>;
}

/** A placeholder block while content loads; it shimmers only inside an `aria-busy` region. */
export function Skeleton({ width = "100%", height = 12 }: { width?: number | string; height?: number | string }) {
  return <span className="ui-skeleton" aria-hidden="true" style={{ width, height }} />;
}

/** A count beside a label, in mono with aligned digits. */
export function Count({ value }: { value: number }) {
  return <span className="ui-count">{value}</span>;
}

/** The server's rule for the initials photo: the first letter of the first two words, uppercase, "?" for none. */
export function initials(name: string): string {
  const text = name
    .split(/\s+/)
    .filter((part) => part !== "")
    .map((part) => String.fromCodePoint(part.codePointAt(0) ?? 0))
    .slice(0, 2)
    .map((ch) => ch.toUpperCase())
    .join("");
  return text === "" ? "?" : text;
}

/** A round photo, or initials while there is none. `src` may be an API path; it loads with the session. */
export function Avatar({ name, src: path, size = 28 }: { name: string; src?: string | null; size?: number }) {
  const src = useAuthedSrc(path);
  const [broken, setBroken] = useState<string | null>(null);
  return (
    <span
      className="ui-avatar"
      style={{ width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.38)) }}
      role="img"
      aria-label={name}
    >
      {src && broken !== src ? <img src={src} alt="" onError={() => setBroken(src)} /> : initials(name)}
    </span>
  );
}

export interface EmptyStateProps {
  title: ReactNode;
  body?: ReactNode;
  icon?: IconName;
  action?: ReactNode;
}

export function EmptyState({ title, body, icon, action }: EmptyStateProps) {
  return (
    <div className="ui-empty">
      {icon ? (
        <span className="ui-empty__icon">
          <Icon name={icon} size={20} />
        </span>
      ) : null}
      <p className="ui-empty__title">{title}</p>
      {body ? <p className="ui-empty__body">{body}</p> : null}
      {action ? <div className="ui-empty__action">{action}</div> : null}
    </div>
  );
}

export interface ToastInput {
  message: ReactNode;
  hint?: ReactNode;
  tone?: Tone;
  /** A button on the toast, such as Undo; a press runs it and closes the toast. */
  action?: { label: string; onClick: () => void };
}

interface ToastItem extends ToastInput {
  id: number;
}

type ShowToast = (toast: ToastInput) => void;

const ToastContext = createContext<ShowToast>(() => undefined);

const TOAST_MS = 4500;
/** A toast with a button (Undo) stays long enough to reach it. */
const ACTION_TOAST_MS = 10000;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);
  const dismiss = useCallback((id: number) => setItems((all) => all.filter((item) => item.id !== id)), []);
  const show = useCallback<ShowToast>(
    (toast) => {
      const id = next.current;
      next.current += 1;
      setItems((all) => [...all.slice(-3), { ...toast, id }]);
      setTimeout(() => dismiss(id), toast.action ? ACTION_TOAST_MS : TOAST_MS);
    },
    [dismiss],
  );
  const value = useMemo(() => show, [show]);
  const layer = useRef<HTMLDivElement>(null);
  // A modal dialog makes everything outside it inert, so the toasts live inside the top open dialog while one is.
  // There their buttons can be pressed, and a press on them is no press on the dialog's backdrop.
  const [host, setHost] = useState<HTMLDialogElement | null>(null);
  const showing = items.length > 0;
  useLayoutEffect(() => {
    if (!showing) return;
    const find = () => {
      const open = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")];
      setHost(open.at(-1) ?? null);
    };
    find();
    const watch = new MutationObserver(find);
    watch.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] });
    return () => watch.disconnect();
  }, [showing]);
  // An open dialog sits in the browser's top layer, above any z-index. The toasts join that layer as a popover,
  // entering it again with each new toast, so they show above the dialog or drawer that was open when they came.
  useLayoutEffect(() => {
    const element = layer.current;
    if (element === null || typeof element.showPopover !== "function") return;
    // Moved into or out of a dialog, the stack is a new element: it enters the top layer from where it now is.
    if (host !== null && !host.contains(element)) return;
    // A dialog that closed or left the page takes the stack with it: the next render puts it back in the body.
    // The popover calls throw on an element that is not in the page, so they never run there.
    if (!element.isConnected) return;
    try {
      if (element.matches(":popover-open")) element.hidePopover();
      if (items.length > 0) element.showPopover();
    } catch {
      // The stack still shows, under an open dialog at worst.
    }
  }, [items, host]);
  const stack = (
      <div ref={layer} className="ui-toasts" role="status" aria-live="polite" popover="manual">
        {items.map((item) => (
          <div className="ui-toast" key={item.id}>
            <span className={`ui-tone--${item.tone ?? "neutral"}`}>
              <span className="ui-dot" aria-hidden="true" />
            </span>
            <div className="ui-toast__text">
              <div>{item.message}</div>
              {item.hint ? <div className="ui-toast__hint">{item.hint}</div> : null}
            </div>
            {item.action ? (
              <button
                type="button"
                className="ui-btn ui-btn--ghost ui-btn--sm"
                onClick={() => {
                  dismiss(item.id);
                  item.action?.onClick();
                }}
              >
                {item.action.label}
              </button>
            ) : null}
            <button type="button" className="ui-btn ui-btn--ghost ui-btn--icon ui-btn--sm" aria-label="Dismiss" onClick={() => dismiss(item.id)}>
              <Icon name="close" size={14} />
            </button>
          </div>
        ))}
      </div>
  );
  return (
    <ToastContext.Provider value={value}>
      {children}
      {showing && host !== null && host.isConnected && host.open ? createPortal(stack, host) : stack}
    </ToastContext.Provider>
  );
}

/** Shows a short message in the corner; it goes away by itself. */
export function useToast(): ShowToast {
  return useContext(ToastContext);
}
