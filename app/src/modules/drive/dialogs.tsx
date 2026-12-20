// The small dialogs of Drive: new folder, rename, delete, move and copy.
import { useEffect, useRef, useState } from "react";

import { Button, Dialog, FormDialog, Select, Skeleton, TextField, useForm, useToast } from "../../ui";
import { driveApi, errorText, isCode } from "./api";
import { extension, nameProblem, nextFreeName, plural } from "./format";
import { ErrorLine, FileIcon } from "./parts";
import { useDrive } from "./state";
import type { DriveFolderPage, DriveItem } from "./types";

const NAME_RULES = {
  name: { label: "Name", required: true, maxLength: 255, check: (value: unknown) => nameProblem(String(value ?? "")) },
};
/** Name conflicts and invalid names land on the name field. */
const NAME_CODES = { already_exists: "name", drive_invalid_name: "name" };

/** "New folder" in a folder (`parentId`) of a drive. */
export function NewFolderDialog({ driveId, parentId, onClose, onCreated }: { driveId: string; parentId: string | null; onClose: () => void; onCreated: (folder: DriveItem) => void }) {
  const toast = useToast();
  const form = useForm({
    formKey: null,
    initial: { name: "" },
    rules: NAME_RULES,
    serverCodes: NAME_CODES,
    onSubmit: (values: { name: string }) => driveApi.createFolder(driveId, parentId, values.name.trim()),
    onSuccess: (folder: DriveItem) => {
      toast({ message: `Folder ${folder.name} created`, tone: "ok" });
      onCreated(folder);
    },
  });
  return (
    <FormDialog form={form} title="New folder" submit="Create" onClose={onClose}>
      <TextField name="name" label="Name" autoComplete="off" placeholder="Untitled folder" />
    </FormDialog>
  );
}

/** Renames a file or folder; the part before the extension is selected, as file managers do. */
export function RenameDialog({ item, onClose, onRenamed }: { item: DriveItem; onClose: () => void; onRenamed: (item: DriveItem) => void }) {
  const form = useForm({
    formKey: null,
    initial: { name: item.name },
    rules: NAME_RULES,
    serverCodes: NAME_CODES,
    onSubmit: (values: { name: string }) => (values.name === item.name ? Promise.resolve(item) : driveApi.rename(item.id, values.name)),
    onSuccess: onRenamed,
  });
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const field = root.current?.closest("dialog")?.querySelector<HTMLInputElement>("input[name='name']");
    const ext = item.kind === "file" ? extension(item.name) : "";
    field?.setSelectionRange(0, ext ? item.name.length - ext.length - 1 : item.name.length);
  }, [item]);
  return (
    <FormDialog form={form} title={`Rename ${item.kind === "folder" ? "folder" : "file"}`} submit="Rename" onClose={onClose}>
      <div ref={root}>
        <TextField name="name" label="Name" autoComplete="off" spellCheck={false} />
      </div>
    </FormDialog>
  );
}

/** Moves to the trash; a hand-over folder is deleted for good with its owner's drive. */
export function DeleteDialog({ items, onClose, onDeleted }: { items: readonly DriveItem[]; onClose: () => void; onDeleted: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = items[0];
  if (!first) return null;
  const handover = items.length === 1 ? first.handover : null;
  const title = handover ? `Delete ${handover.from_name}'s files?` : items.length === 1 ? `Move ${first.name} to the trash?` : `Move ${plural(items.length, "item")} to the trash?`;
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      for (const item of items) await driveApi.remove(item.id);
      toast({ message: handover ? `${handover.from_name}'s files were deleted` : items.length === 1 ? `${first.name} moved to the trash` : `${plural(items.length, "item")} moved to the trash`, tone: "ok" });
      onDeleted();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      role="alertdialog"
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" busy={busy} onClick={() => void run()}>
            {handover ? "Delete for good" : "Move to trash"}
          </Button>
        </>
      }
    >
      <div className="drive-stack">
        {handover ? (
          <p>
            These are the files {handover.from_name} left. Deleting the folder removes them and {handover.from_name}'s drive for good. Copy anything you
            want to keep into your own drive first.
          </p>
        ) : (
          <p>{items.length === 1 && first.kind === "folder" ? "The folder and everything in it go to the trash." : "You can restore it from the trash."}</p>
        )}
        {error ? <ErrorLine>{error}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}

interface Spot {
  driveId: string;
  folderId: string | null;
}

/**
 * Moves or copies an item into a folder the person picks. A move to another drive copies, then deletes
 * the original, as the server asks.
 */
export function MoveCopyDialog({ item, mode, onClose, onDone }: { item: DriveItem; mode: "move" | "copy"; onClose: () => void; onDone: (made: DriveItem) => void }) {
  const toast = useToast();
  const { drives } = useDrive();
  const writable = drives.filter((drive) => drive.role !== "viewer");
  const startDrive = writable.some((drive) => drive.id === item.drive_id) ? item.drive_id : (writable[0]?.id ?? item.drive_id);
  const [spot, setSpot] = useState<Spot>({ driveId: startDrive, folderId: startDrive === item.drive_id ? item.parent_id : null });
  const [page, setPage] = useState<{ key: string; page: DriveFolderPage } | null>(null);
  const [failed, setFailed] = useState<{ key: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const key = `${spot.driveId}/${spot.folderId ?? ""}/${round}`;

  useEffect(() => {
    let live = true;
    driveApi.items(spot.driveId, spot.folderId).then(
      (found) => live && setPage({ key, page: found }),
      (failure: unknown) => live && setFailed({ key, message: errorText(failure) }),
    );
    return () => {
      live = false;
    };
  }, [spot.driveId, spot.folderId, key]);

  const current = page?.key === key ? page.page : null;
  const loadError = failed?.key === key ? failed.message : null;
  const folders = current ? current.items.filter((one) => one.kind === "folder" && one.id !== item.id && !one.handover) : [];
  const here = current?.folder ?? null;
  const sameFolder = here !== null && here.id === item.parent_id;
  const allowed = here !== null && here.can_edit && !(mode === "move" && sameFolder);
  const verb = mode === "move" ? "Move" : "Copy";

  const run = async () => {
    if (!here || !current) return;
    setBusy(true);
    setError(null);
    const taken = new Set(current.items.map((one) => one.name.toLowerCase()));
    const freeName = () => nextFreeName(item.name, (name) => taken.has(name.toLowerCase()));
    try {
      let made: DriveItem;
      if (mode === "move" && here.drive_id === item.drive_id) {
        made = await driveApi.move(item.id, here.id);
      } else {
        const name = taken.has(item.name.toLowerCase()) ? freeName() : undefined;
        made = await driveApi.copy(item.id, here.id, here.drive_id, name).catch((failure: unknown) => {
          if (isCode(failure, "already_exists")) return driveApi.copy(item.id, here.id, here.drive_id, freeName());
          throw failure;
        });
        if (mode === "move") await driveApi.remove(item.id);
      }
      toast({ message: `${item.name} ${mode === "move" ? "moved" : "copied"} to ${here.parent_id ? here.name : (drives.find((drive) => drive.id === here.drive_id)?.name ?? "the drive")}`, tone: "ok" });
      onDone(made);
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };

  const driveOptions = writable.map((drive) => ({ value: drive.id, label: drive.name }));
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={`${verb} ${item.name}`}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} disabled={!allowed} onClick={() => void run()}>
            {verb} here
          </Button>
        </>
      }
    >
      <div className="drive-stack drive-picker">
        {driveOptions.length > 1 ? (
          <label className="ui-field">
            <span className="ui-field__label">Drive</span>
            <Select options={driveOptions} value={spot.driveId} onChange={(value) => setSpot({ driveId: value, folderId: null })} />
          </label>
        ) : null}
        <nav className="drive-crumbs drive-crumbs--small" aria-label="Folder">
          {(current?.crumbs ?? []).map((crumb, index) => ({ ...crumb, name: index === 0 ? (drives.find((drive) => drive.root_id === crumb.id)?.name ?? crumb.name) : crumb.name })).map((crumb, index, all) => (
            <span key={crumb.id} className="drive-crumbs__part">
              {index < all.length - 1 ? (
                <button type="button" className="drive-crumbs__link" onClick={() => setSpot({ driveId: spot.driveId, folderId: index === 0 ? null : crumb.id })}>
                  {crumb.name}
                </button>
              ) : (
                <span aria-current="location">{crumb.name}</span>
              )}
              {index < all.length - 1 ? <span className="drive-crumbs__sep" aria-hidden="true">/</span> : null}
            </span>
          ))}
        </nav>
        {loadError ? <ErrorLine onRetry={() => setRound((n) => n + 1)}>{loadError}</ErrorLine> : null}
        {!current && !loadError ? (
          <div className="drive-skeleton" aria-busy="true" aria-label="Loading folders">
            <Skeleton height={28} />
            <Skeleton height={28} />
          </div>
        ) : null}
        {current ? (
          folders.length ? (
            <ul className="drive-picker__list" aria-label="Folders">
              {folders.map((folder) => (
                <li key={folder.id}>
                  <button type="button" className="drive-picker__row" onClick={() => setSpot({ driveId: spot.driveId, folderId: folder.id })}>
                    <FileIcon item={folder} />
                    <span className="drive-name">{folder.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="drive-muted">{`No folders in here. ${verb} here, or go back with the path above.`}</p>
          )
        ) : null}
        {current && !here?.can_edit ? <p className="drive-muted">You can only view this folder.</p> : null}
        {mode === "move" && sameFolder ? <p className="drive-muted">It is already in this folder.</p> : null}
        {error ? <ErrorLine>{error}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}
