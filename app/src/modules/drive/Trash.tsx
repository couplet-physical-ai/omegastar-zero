// A drive's trash: restore an item where it was (or under a new name when the place is taken), delete it for good,
// or empty the trash.
import { useState } from "react";

import { useRouter } from "../../shell/router";
import { useLoad } from "../../shell/useLoad";
import { Button, EmptyState, FormDialog, Select, Skeleton, TextField, useForm, useToast } from "../../ui";
import { driveApi, errorText, isCode } from "./api";
import { formatBytes, formatDateTime, formatWhen, nameProblem, nextFreeName } from "./format";
import { Actions, Confirm, ErrorLine, FileIcon } from "./parts";
import { paths } from "./routes";
import { findDrive, useDrive } from "./state";
import type { DriveTrashEntry } from "./types";

/** "My drive / Projects": the folder an item was in, from its path. */
export function placeOf(driveName: string, path: string): string {
  const folders = path.split("/").filter(Boolean).slice(0, -1);
  return [driveName, ...folders].join(" / ");
}

function RestoreAsDialog({ driveId, entry, onClose, onRestored }: { driveId: string; entry: DriveTrashEntry; onClose: () => void; onRestored: () => void }) {
  const form = useForm({
    formKey: null,
    initial: { name: nextFreeName(entry.name, (name) => name === entry.name) },
    rules: { name: { label: "Name", required: true, maxLength: 255, check: (value: unknown) => nameProblem(String(value ?? "")) } },
    serverCodes: { already_exists: "name", drive_invalid_name: "name" },
    onSubmit: (values: { name: string }) => driveApi.restore(driveId, entry.id, { name: values.name }),
    onSuccess: onRestored,
  });
  return (
    <FormDialog form={form} title={`Restore ${entry.name}`} submit="Restore" onClose={onClose} description="Something with this name is already where it was. Restore it under another name.">
      <TextField name="name" label="Name" autoComplete="off" />
    </FormDialog>
  );
}

type Open = { kind: "forever" | "rename"; entry: DriveTrashEntry } | { kind: "empty" } | null;

/** `/drive/trash` and `/drive/trash/<drive id>`. */
export function Trash({ driveId }: { driveId: string }) {
  const { drives, version, changed, can } = useDrive();
  const { navigate } = useRouter();
  const toast = useToast();
  const [round, setRound] = useState(0);
  const [open, setOpen] = useState<Open>(null);
  const loaded = useLoad(() => driveApi.trash(driveId), `${driveId}/${version}/${round}`);
  const drive = findDrive(drives, driveId);
  const choices = drives.filter((one) => one.role !== "viewer").map((one) => ({ value: one.kind === "personal" ? "personal" : one.id, label: one.name }));
  const list = loaded.data?.items ?? [];
  const editable = can.write && (drive ? drive.role !== "viewer" : true);
  const reload = () => {
    setRound((n) => n + 1);
    changed();
  };
  const restore = async (entry: DriveTrashEntry) => {
    try {
      await driveApi.restore(driveId, entry.id);
      toast({ message: `${entry.name} is back in ${placeOf(drive?.name ?? "its drive", entry.original_path)}`, tone: "ok" });
      reload();
    } catch (failure) {
      if (isCode(failure, "already_exists")) setOpen({ kind: "rename", entry });
      else toast({ message: `${entry.name} was not restored`, hint: errorText(failure), tone: "error" });
    }
  };
  return (
    <div className="drive-body">
      <div className="drive-bar">
        <h2 className="drive-title">Trash</h2>
        <div className="drive-bar__tools">
          {choices.length > 1 ? <Select aria-label="Drive" options={choices} value={drive?.kind === "personal" ? "personal" : driveId} onChange={(value) => navigate(paths.trash(value))} /> : null}
          {editable && list.length ? (
            <Button size="sm" variant="danger" icon="trash" onClick={() => setOpen({ kind: "empty" })}>
              Empty trash
            </Button>
          ) : null}
        </div>
      </div>
      <p className="drive-muted drive-lede">Deleted files and folders wait here until you restore them or delete them for good.</p>
      {loaded.error && !loaded.data ? <ErrorLine onRetry={loaded.reload}>{errorText(loaded.error)}</ErrorLine> : null}
      {!loaded.data && !loaded.error ? <Skeleton height={30} /> : null}
      {loaded.data && !list.length ? <EmptyState icon="trash" title="The trash is empty" body="What you delete in this drive shows here." /> : null}
      {list.length ? (
        <table className="drive-table" aria-label="In the trash">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Deleted</th>
              <th scope="col" className="drive-right">
                Size
              </th>
              <th scope="col">
                <span className="drive-sr">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {list.map((entry) => (
              <tr key={entry.id} className="drive-row drive-row--static">
                <td className="drive-cell-name">
                  <span className="drive-namecell">
                    <FileIcon item={{ kind: entry.kind, name: entry.name, mime_type: null }} />
                    <span className="drive-namecell__text">
                      <span className="drive-name">{entry.name}</span>
                      <span className="drive-muted drive-small drive-second" title={entry.original_path}>
                        Was in {placeOf(drive?.name ?? "the drive", entry.original_path)}
                      </span>
                      <span className="drive-muted drive-small drive-phone-meta">Deleted {formatWhen(entry.deleted_at)}</span>
                    </span>
                  </span>
                </td>
                <td className="drive-cell-changed">
                  <time dateTime={entry.deleted_at ?? undefined} title={formatDateTime(entry.deleted_at)}>
                    {formatWhen(entry.deleted_at)}
                  </time>
                </td>
                <td className="drive-cell-size drive-right">{formatBytes(entry.size)}</td>
                <td className="drive-cell-actions">
                  {editable ? (
                    <span className="drive-row-tools">
                      <Button size="sm" className="drive-wide-only" onClick={() => void restore(entry)}>
                        Restore
                      </Button>
                      <Actions
                        label={`Actions for ${entry.name}`}
                        title={entry.name}
                        entries={[
                          { label: "Restore", icon: "arrowLeft", onSelect: () => void restore(entry) },
                          { kind: "separator" },
                          { label: "Delete for good…", icon: "trash", danger: true, onSelect: () => setOpen({ kind: "forever", entry }) },
                        ]}
                      />
                    </span>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {open?.kind === "forever" ? (
        <Confirm
          title={`Delete ${open.entry.name} for good?`}
          confirm="Delete for good"
          danger
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await driveApi.deleteForever(driveId, open.entry.id);
            setOpen(null);
            reload();
          }}
        >
          <p>{open.entry.kind === "folder" ? "The folder and everything in it are" : "It is"} gone for good, with its versions and comments. This cannot be undone.</p>
        </Confirm>
      ) : null}
      {open?.kind === "empty" ? (
        <Confirm
          title="Empty the trash?"
          confirm="Empty trash"
          danger
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await driveApi.emptyTrash(driveId);
            setOpen(null);
            toast({ message: "The trash is empty", tone: "ok" });
            reload();
          }}
        >
          <p>Everything in the trash of {drive?.name ?? "this drive"} is deleted for good. This cannot be undone.</p>
        </Confirm>
      ) : null}
      {open?.kind === "rename" ? (
        <RestoreAsDialog
          driveId={driveId}
          entry={open.entry}
          onClose={() => setOpen(null)}
          onRestored={() => {
            setOpen(null);
            reload();
          }}
        />
      ) : null}
    </div>
  );
}
