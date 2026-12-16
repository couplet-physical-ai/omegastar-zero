// A row's menu (right-click, Shift+F10, the ContextMenu key): what you can do to that page here. Read-only spaces
// get Open and Copy link only.

import type { MenuEntry } from "../../../host/menus";
import { keys } from "../../../host/human";

export interface RowMenuActions {
  open(): void;
  child(): void;
  rename(): void;
  copy(): void;
  up(): void;
  down(): void;
  trash(): void;
}

export function rowMenu(a: RowMenuActions, o: { canEdit: boolean; canUp: boolean; canDown: boolean }): MenuEntry[] {
  const read: MenuEntry[] = [{ label: "Open", icon: "book-open", keys: keys("enter"), run: a.open }];
  const link: MenuEntry = { label: "Copy link", icon: "link", run: a.copy };
  if (!o.canEdit) return [...read, link];
  return [
    ...read,
    { label: "New child page", icon: "plus", run: a.child },
    { label: "Rename", icon: "pencil", keys: "F2", run: a.rename },
    link,
    "sep",
    { label: "Move up", keys: keys("alt+shift+up"), disabled: !o.canUp, run: a.up },
    { label: "Move down", keys: keys("alt+shift+down"), disabled: !o.canDown, run: a.down },
    "sep",
    { label: "Move to trash", icon: "trash", run: a.trash },
  ];
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
