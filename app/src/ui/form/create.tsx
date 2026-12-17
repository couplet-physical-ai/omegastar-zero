// "Add new …" at the end of every list of things people can create:
// a department in Add person, a supplier in a purchase order.
// The entry opens the entity's own small create form in a dialog.
// When it is saved, the list picks the new entity, and the form behind keeps everything typed in it.
// Lists show the entry only to people who hold the permission the server checks.
import { type ComponentType, createContext, type ReactNode, useContext, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface CreateFormProps<T> {
  /** What was typed in the list's search box, if anything, to start the new entity's name with. */
  initialText: string;
  /** Hands the created entity back; the list picks it and the dialog closes. */
  onCreated: (created: T) => void;
  /** Closes the dialog. Cancel discards the draft first; Escape keeps it. */
  onClose: () => void;
}

/** How a list creates one more of what it lists. */
export interface Creator<T> {
  /** The entity in words, such as `department`: the entry reads "Add new department…". */
  noun: string;
  /** The permission the server checks before it creates one; any one of several will do. Admins hold every permission. */
  permission: string | readonly string[];
  /** The small create form, a `FormDialog` that calls `onCreated` with the new entity. */
  Form: ComponentType<CreateFormProps<T>>;
}

/** Whether the signed-in person holds a permission. */
export type Can = (permission: string) => boolean;

const CanContext = createContext<Can>(() => false);

/** Tells lists what the signed-in person may create; without it, no list offers "Add new". */
export function PermissionsProvider({ can, children }: { can: Can; children: ReactNode }) {
  return <CanContext.Provider value={can}>{children}</CanContext.Provider>;
}

export const useCan = (): Can => useContext(CanContext);

/** Whether a person with these permissions and roles (as `/me` lists them) holds `permission`, as `Actor::can` decides. */
export function holds(permissions: readonly string[], roles: readonly string[], permission: string): boolean {
  return roles.includes("admin") || permissions.includes("admin") || permissions.includes(permission);
}

export interface CreateEntry {
  /** The person may create one, so the list shows the entry. */
  allowed: boolean;
  /** "Add new department…". */
  label: string;
  /** Opens the create dialog, starting the name from `text`. */
  start: (text?: string) => void;
  open: boolean;
  /** The dialog, to render anywhere: it goes to the end of the page, outside any form. */
  dialog: ReactNode;
}

/** One "Add new …" row of a list that creates several kinds of thing. */
export interface CreateRow {
  allowed: boolean;
  label: string;
  start: (text?: string) => void;
}

/**
 * The "Add new …" rows of a list that holds several kinds of thing, such as people, departments, teams and roles
 * in a share list. There is one row per creator, and the dialog of whichever row was chosen.
 */
export function useCreateEntries<T>(creators: readonly Creator<T>[] | undefined, onCreated: (created: T) => void): { rows: CreateRow[]; open: boolean; dialog: ReactNode } {
  const can = useCan();
  const [open, setOpen] = useState<{ index: number; text: string } | null>(null);
  const back = useRef<HTMLElement | null>(null);
  const close = () => {
    setOpen(null);
    const target = back.current;
    back.current = null;
    if (target?.isConnected) setTimeout(() => target.focus(), 0);
  };
  const rows = (creators ?? []).map((creator, index) => {
    const permissions = typeof creator.permission === "string" ? [creator.permission] : creator.permission;
    return {
      allowed: permissions.some((permission) => can(permission)),
      label: `Add new ${creator.noun}…`,
      start: (text = "") => {
        back.current = typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null);
        setOpen({ index, text });
      },
    };
  });
  const Create = open ? creators?.[open.index]?.Form : undefined;
  const dialog =
    Create && open && typeof document !== "undefined"
      ? createPortal(
          <Create
            initialText={open.text}
            onClose={close}
            onCreated={(created) => {
              close();
              onCreated(created);
            }}
          />,
          document.body,
        )
      : null;
  return { rows, open: open !== null, dialog };
}

/** The "Add new …" entry of one list: whether to show it, its words, and the dialog it opens. */
export function useCreateEntry<T>(creator: Creator<T> | undefined, onCreated: (created: T) => void): CreateEntry {
  const { rows, open, dialog } = useCreateEntries(creator ? [creator] : undefined, onCreated);
  const row = rows[0];
  return { allowed: row?.allowed ?? false, label: row?.label ?? "", start: row?.start ?? (() => undefined), open, dialog };
}

/** A creator of one kind made into a creator of another, such as a department creator that hands back a share principal. */
export function mapCreator<T, U>(creator: Creator<T>, convert: (created: T) => U): Creator<U> {
  function Mapped({ initialText, onCreated, onClose }: CreateFormProps<U>) {
    const Inner = creator.Form;
    return <Inner initialText={initialText} onClose={onClose} onCreated={(created) => onCreated(convert(created))} />;
  }
  return { noun: creator.noun, permission: creator.permission, Form: Mapped };
}
