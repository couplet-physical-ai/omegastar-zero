import {
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import { IconButton, cx } from "./controls";
import type { IconName } from "./Icon";
import { Icon } from "./Icon";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** `alertdialog` for a dialog that asks before something that cannot be undone. */
  role?: "dialog" | "alertdialog";
  /** Words under the title that the dialog's `aria-describedby` names. */
  description?: ReactNode;
}

function Modal({ open, onClose, title, children, footer, className, role, description }: ModalProps & { className: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  // Whether the press that ends in a click started on the backdrop.
  // On a phone a tap on Save with the keyboard up can close the keyboard and move the sheet first.
  // The click alone would then land on the backdrop.
  const pressOnBackdrop = useRef(false);
  const titleId = useId();
  const descriptionId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={className}
      role={role === "alertdialog" ? "alertdialog" : undefined}
      aria-modal={role === "alertdialog" ? true : undefined}
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      onCancel={(event) => {
        // A dialog opened from inside this one (an "Add new" form) sends its Escape through React's tree too.
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        pressOnBackdrop.current = event.target === ref.current;
      }}
      onClick={(event) => {
        const fromBackdrop = pressOnBackdrop.current;
        pressOnBackdrop.current = false;
        if (fromBackdrop && event.target === ref.current) onClose();
      }}
    >
      {open ? (
        <>
          <div className="ui-dialog__head">
            <h2 className="ui-dialog__title" id={titleId}>
              {title}
            </h2>
            <IconButton icon="close" label="Close" size="sm" onClick={onClose} />
          </div>
          <div className="ui-dialog__body">
            {description ? (
              <p className="ui-dialog__description" id={descriptionId}>
                {description}
              </p>
            ) : null}
            {children}
          </div>
          {footer ? (
            <div className="ui-dialog__foot" onMouseDown={keepTyping}>
              {footer}
            </div>
          ) : null}
        </>
      ) : null}
    </dialog>
  );
}

/** Whether `element` takes typed text, so a phone shows its keyboard while it has focus. */
function takesText(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element.isContentEditable || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) return true;
  return element instanceof HTMLInputElement && !/^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/.test(element.type);
}

/**
 * A press on a footer button while a field has focus keeps that focus until the click. On a phone, moving focus first
 * closes the keyboard and moves the sheet, and the click that follows is lost: Save or Turn on did nothing.
 */
function keepTyping(event: ReactMouseEvent<HTMLDivElement>): void {
  if (!(event.target instanceof Element) || !event.target.closest("button")) return;
  const active = document.activeElement;
  if (takesText(active) && event.currentTarget.parentElement?.contains(active)) event.preventDefault();
}

export interface DialogProps extends ModalProps {
  wide?: boolean;
}

/** A modal dialog; Escape and a click outside call `onClose`. */
export function Dialog({ wide = false, ...props }: DialogProps) {
  return <Modal {...props} className={cx("ui-dialog", wide && "ui-dialog--wide")} />;
}

/** A modal panel on the right edge, for details and edit forms. */
export function Drawer(props: ModalProps) {
  return <Modal {...props} className="ui-drawer" />;
}

/** A modal panel that rises from the bottom edge, for a phone's extra choices. */
export function Sheet(props: ModalProps) {
  return <Modal {...props} className="ui-sheet" />;
}

export type MenuEntry =
  | { kind?: "item"; label: string; onSelect: () => void; icon?: IconName; danger?: boolean }
  | { kind: "separator" }
  | { kind: "label"; label: string; detail?: string };

export interface MenuProps {
  /** Renders the button that opens the menu; spread `props` onto it. */
  renderTrigger: (props: {
    "aria-haspopup": "menu";
    "aria-expanded": boolean;
    "aria-controls": string;
    onClick: () => void;
  }) => ReactNode;
  items: readonly MenuEntry[];
  placement?: "down-end" | "down-start" | "up-start";
}

export function Menu({ renderTrigger, items, placement = "down-end" }: MenuProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return undefined;
    list.current?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
    const onDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);
  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? [])];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      root.current?.querySelector<HTMLButtonElement>("[aria-haspopup]")?.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      buttons[(at + step + buttons.length) % buttons.length]?.focus();
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  };
  return (
    <div className="ui-menu" ref={root}>
      {renderTrigger({
        "aria-haspopup": "menu",
        "aria-expanded": open,
        "aria-controls": id,
        onClick: () => setOpen((value) => !value),
      })}
      {/* On a phone the list is a bottom sheet over this scrim (ui.css); a tap on it closes the menu without reaching the page. */}
      {open ? <div className="ui-menu-backdrop" aria-hidden="true" onClick={() => setOpen(false)} /> : null}
      {open ? (
        <ul className={`ui-menu-list ui-menu-list--${placement}`} role="menu" id={id} ref={list} onKeyDown={onKeyDown}>
          {items.map((entry, index) => {
            if (entry.kind === "separator") return <li key={index} className="ui-menu-sep" role="separator" />;
            if (entry.kind === "label")
              return (
                <li key={index} className="ui-menu-label" role="presentation">
                  <div className="ui-menu-label__main">{entry.label}</div>
                  {entry.detail ? <div>{entry.detail}</div> : null}
                </li>
              );
            return (
              <li key={index} role="none">
                <button
                  type="button"
                  role="menuitem"
                  className={cx("ui-menu-item", entry.danger && "ui-menu-item--danger")}
                  onClick={() => {
                    setOpen(false);
                    entry.onSelect();
                  }}
                >
                  {entry.icon ? <Icon name={entry.icon} size={15} /> : null}
                  {entry.label}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
