// What a person can do with one item, as menu entries, and the dialogs those entries open.
import { type ReactNode, useState } from "react";

import { useRouter } from "../../shell/router";
import { type MenuEntry, useToast } from "../../ui";
import { errorText } from "./api";
import { type DetailsTab, DetailsDrawer } from "./Details";
import { DeleteDialog, MoveCopyDialog, RenameDialog } from "./dialogs";
import { download } from "./parts";
import { paths } from "./routes";
import { ShareDialog } from "./ShareDialog";
import { useDrive } from "./state";
import type { DriveItem } from "./types";

type Open =
  | { kind: "rename" | "move" | "copy" | "delete" | "share"; item: DriveItem }
  | { kind: "details"; item: DriveItem; tab: DetailsTab }
  | null;

/** Where an item opens: a folder's list, or a file's page. */
export const openPath = (item: Pick<DriveItem, "id" | "kind" | "drive_id">): string => (item.kind === "folder" ? paths.folder(item.drive_id, item.id) : paths.item(item.id));

export interface ItemActions {
  entries: (item: DriveItem, options?: { open?: boolean; details?: boolean }) => MenuEntry[];
  /** Opens a dialog straight away, as a toolbar button does. */
  start: (kind: "rename" | "move" | "copy" | "delete" | "share", item: DriveItem) => void;
  details: (item: DriveItem, tab?: DetailsTab) => void;
  /** Render once, anywhere: the dialog that is open. */
  dialogs: ReactNode;
}

/**
 * The actions of items on a screen. `onChanged` runs after a change with the item as it is now (null when it went
 * away), so the screen can reload or leave.
 */
export function useItemActions(onChanged: (item: DriveItem | null, kind: string) => void): ItemActions {
  const { can, drives, changed } = useDrive();
  const { navigate } = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState<Open>(null);
  const close = () => setOpen(null);
  const done = (item: DriveItem | null, kind: string) => {
    setOpen(null);
    changed();
    onChanged(item, kind);
  };
  const get = async (item: DriveItem) => {
    try {
      await download(item);
    } catch (failure) {
      toast({ message: "The download did not start", hint: errorText(failure), tone: "error" });
    }
  };
  const writable = can.write && drives.some((drive) => drive.role !== "viewer");

  const entries = (item: DriveItem, options: { open?: boolean; details?: boolean } = {}): MenuEntry[] => {
    const list: MenuEntry[] = [];
    if (options.open) list.push({ label: "Open", icon: item.kind === "folder" ? "folder" : "arrowRight", onSelect: () => navigate(openPath(item)) });
    list.push({ label: item.kind === "folder" ? "Download as zip" : "Download", icon: "download", onSelect: () => void get(item) });
    if (item.can_share && can.write) list.push({ label: "Share…", icon: "people", onSelect: () => setOpen({ kind: "share", item }) });
    if (options.details !== false) {
      list.push({ label: "Details", icon: "list", onSelect: () => setOpen({ kind: "details", item, tab: "details" }) });
      list.push({ label: "Comments", icon: "chat", onSelect: () => setOpen({ kind: "details", item, tab: "comments" }) });
      if (item.kind === "file") list.push({ label: "Versions", icon: "clock", onSelect: () => setOpen({ kind: "details", item, tab: "versions" }) });
    }
    const changes: MenuEntry[] = [];
    if (item.can_edit && can.write && !item.handover) changes.push({ label: "Rename…", icon: "pencil", onSelect: () => setOpen({ kind: "rename", item }) });
    if (item.can_edit && item.can_delete && can.write && !item.handover) changes.push({ label: "Move…", icon: "folder", onSelect: () => setOpen({ kind: "move", item }) });
    if (writable) changes.push({ label: "Copy to…", icon: "copy", onSelect: () => setOpen({ kind: "copy", item }) });
    if (changes.length) list.push({ kind: "separator" }, ...changes);
    if (item.can_delete && can.write) {
      list.push({ kind: "separator" }, { label: item.handover ? "Delete for good…" : "Move to trash", icon: "trash", danger: true, onSelect: () => setOpen({ kind: "delete", item }) });
    }
    return list;
  };

  let dialogs: ReactNode = null;
  if (open?.kind === "rename") dialogs = <RenameDialog item={open.item} onClose={close} onRenamed={(item) => done(item, "rename")} />;
  else if (open?.kind === "move" || open?.kind === "copy") {
    dialogs = <MoveCopyDialog item={open.item} mode={open.kind} onClose={close} onDone={(made) => done(open.kind === "move" ? made : open.item, open.kind)} />;
  } else if (open?.kind === "delete") dialogs = <DeleteDialog items={[open.item]} onClose={close} onDeleted={() => done(null, "delete")} />;
  else if (open?.kind === "share") dialogs = <ShareDialog item={open.item} onClose={close} />;
  else if (open?.kind === "details") {
    dialogs = (
      <DetailsDrawer
        item={open.item}
        tab={open.tab}
        onClose={close}
        onChanged={(item) => {
          setOpen({ kind: "details", item, tab: "versions" });
          changed();
          onChanged(item, "version");
        }}
      />
    );
  }
  return {
    entries,
    start: (kind, item) => setOpen({ kind, item }),
    details: (item, tab = "details") => setOpen({ kind: "details", item, tab }),
    dialogs,
  };
}
