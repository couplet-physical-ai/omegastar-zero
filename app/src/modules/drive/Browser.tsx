// One folder of a drive: where it is, what is in it, and the New menu. New makes a folder, an upload, or a blank
// document, spreadsheet or presentation that opens in its editor, by button or by dropping files.
import { type ReactNode, useRef, useState } from "react";

import { Link, useRouter } from "../../shell/router";
import { useLoad } from "../../shell/useLoad";
import { Button, cx, EmptyState, Icon, IconButton, Menu, type MenuEntry, Sheet, Skeleton, useToast } from "../../ui";
import { useItemActions } from "./actions";
import { driveApi, errorText, takeEarly } from "./api";
import { NewFolderDialog } from "./dialogs";
import { NEW_KINDS, type NewKind } from "./editors/index";
import { createBlank } from "./editors/shared/newFile";
import { ItemList, useViewMode } from "./ItemList";
import { ErrorLine, Quota } from "./parts";
import { paths } from "./routes";
import { DriveMembersDialog } from "./SharedDrives";
import { findDrive, isPersonal, useDrive } from "./state";
import type { DriveCrumb, DriveFolderPage, DriveSpace } from "./types";
import { uploads } from "./upload";
import { useFileDrop } from "./Uploads";

/** Where a folder sits: the drive or "Shared with me" first, then each folder above it. */
function Crumbs({ page, drive, handoverRoot }: { page: DriveFolderPage; drive: DriveSpace | undefined; handoverRoot: boolean }) {
  const crumbs: DriveCrumb[] = page.crumbs.length ? page.crumbs : [{ id: page.folder.id, name: page.folder.name }];
  const parts: { label: string; to: string | null }[] = [];
  const atRoot = drive && crumbs[0]?.id === drive.root_id;
  if (!drive) parts.push(handoverRoot ? { label: "My drive", to: paths.mine() } : { label: "Shared with me", to: paths.shared() });
  else if (drive.kind === "shared") parts.push({ label: "Shared drives", to: paths.drives() });
  crumbs.forEach((crumb, index) => {
    const label = index === 0 && atRoot ? (drive?.kind === "personal" ? "My drive" : (drive?.name ?? crumb.name)) : crumb.name;
    const to = index === 0 && atRoot ? paths.folder(drive?.kind === "personal" ? "personal" : page.folder.drive_id) : paths.folder(page.folder.drive_id, crumb.id);
    parts.push({ label, to });
  });
  return (
    <nav className="drive-crumbs" aria-label="Folder path">
      <ol>
        {parts.map((part, index) => (
          <li key={`${index}-${part.label}`} className="drive-crumbs__part">
            {index < parts.length - 1 && part.to ? (
              <Link to={part.to} className="drive-crumbs__link">
                {part.label}
              </Link>
            ) : (
              <h2 className="drive-crumbs__here" aria-current="location">
                {part.label}
              </h2>
            )}
            {index < parts.length - 1 ? (
              <span className="drive-crumbs__sep" aria-hidden="true">
                /
              </span>
            ) : null}
          </li>
        ))}
      </ol>
    </nav>
  );
}

export function ViewToggle({ view, onView }: { view: "list" | "grid"; onView: (view: "list" | "grid") => void }) {
  return (
    <div className="drive-toggle" role="group" aria-label="Show as">
      <IconButton icon="list" size="sm" label="List" aria-pressed={view === "list"} className={cx(view === "list" && "drive-toggle--on")} onClick={() => onView("list")} />
      <IconButton icon="grid" size="sm" label="Grid" aria-pressed={view === "grid"} className={cx(view === "grid" && "drive-toggle--on")} onClick={() => onView("grid")} />
    </div>
  );
}

/** The folder `folderId` (null: the root) of drive `driveId` (`personal` or an id). */
export function Browser({ driveId, folderId }: { driveId: string; folderId: string | null }) {
  const { drives, personal, handovers, version, can, phone, changed } = useDrive();
  const { navigate } = useRouter();
  const toast = useToast();
  const [making, setMaking] = useState<NewKind["id"] | null>(null);
  const [view, setView] = useViewMode();
  const [round, setRound] = useState(0);
  const [creating, setCreating] = useState(false);
  const [adding, setAdding] = useState(false);
  const [members, setMembers] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const wanted = isPersonal(personal, driveId) && !folderId ? "personal" : driveId;
  const key = `${wanted}/${folderId ?? ""}`;
  const loaded = useLoad(
    async () => ({ key, page: await takeEarly(`items/${key}`, () => driveApi.items(wanted, folderId)) }),
    `${key}/${version}/${round}`,
  );
  const actions = useItemActions((item, kind) => {
    setRound((n) => n + 1);
    if (kind === "delete" && !item) return;
  });
  const current = loaded.data?.key === key ? loaded.data.page : null;
  const folder = current?.folder ?? null;
  const drive = folder ? drives.find((one) => one.id === folder.drive_id) : findDrive(drives, wanted);
  const handoverRoot = Boolean(current && handovers.some((one) => one.folder_id === current.crumbs[0]?.id));
  const writable = Boolean(folder?.can_edit && can.write);
  const add = (files: File[]) => {
    if (!folder || !files.length) return;
    uploads.add(files, folder.drive_id, folder.id);
  };
  const drop = useFileDrop(writable, add);
  /** A blank file of `kind` in this folder, opened in its editor once it is there. */
  const make = async (kind: NewKind) => {
    if (!folder || making) return;
    setMaking(kind.id);
    try {
      const names = current?.items.map((one) => one.name) ?? [];
      const made = await createBlank(kind, { driveId: folder.drive_id, parentId: folder.id, names }, uploads);
      changed();
      navigate(paths.item(made.id));
    } catch (error) {
      toast({ message: `The new ${kind.label.toLowerCase()} was not made`, hint: errorText(error), tone: "error" });
    } finally {
      setMaking(null);
    }
  };

  if (!current) {
    if (loaded.error) {
      return (
        <div className="drive-body">
          <ErrorLine onRetry={loaded.reload}>{loaded.error.status === 404 ? "This folder is not there, or you cannot open it." : `The folder did not load. ${errorText(loaded.error)}`}</ErrorLine>
          <div>
            <Button onClick={() => navigate(paths.mine())}>Go to My drive</Button>
          </div>
        </div>
      );
    }
    return (
      <div className="drive-body" aria-busy="true">
        <Skeleton height={22} width={220} />
        <div className="drive-skeleton" aria-label="Loading the folder">
          {[0, 1, 2, 3, 4].map((n) => (
            <Skeleton key={n} height={30} />
          ))}
        </div>
      </div>
    );
  }

  const atRoot = !current.folder.parent_id;
  let tools: ReactNode = null;
  if (writable && phone) {
    tools = (
      <Button variant="primary" icon="plus" size="sm" onClick={() => setAdding(true)} aria-haspopup="dialog" busy={making !== null}>
        New
      </Button>
    );
  } else if (writable) {
    const entries: MenuEntry[] = [
      { label: "New folder", icon: "folder", onSelect: () => setCreating(true) },
      { label: "Upload files", icon: "upload", onSelect: () => input.current?.click() },
      { kind: "separator" },
      ...NEW_KINDS.map((kind): MenuEntry => ({ label: kind.label, icon: kind.icon, onSelect: () => void make(kind) })),
    ];
    tools = (
      <Menu
        items={entries}
        renderTrigger={(props) => (
          <Button {...props} variant="primary" icon="plus" size="sm" busy={making !== null}>
            New
            <Icon name="chevronDown" size={12} />
          </Button>
        )}
      />
    );
  }

  return (
    <div className={cx("drive-body drive-drop", drop.over && "drive-drop--over")} {...drop.handlers}>
      <div className="drive-bar">
        <Crumbs page={current} drive={drive} handoverRoot={handoverRoot} />
        <div className="drive-bar__tools">
          {drive?.kind === "shared" && atRoot ? (
            <Button size="sm" variant="ghost" icon="people" onClick={() => setMembers(true)}>
              Members
            </Button>
          ) : null}
          <ViewToggle view={view} onView={setView} />
          {tools}
        </div>
      </div>
      {drive?.kind === "shared" && atRoot && drive.description ? <p className="drive-muted drive-lede">{drive.description}</p> : null}
      {current.folder.handover ? (
        <p className="drive-note">
          {current.folder.handover.from_name} left, and their files came to you. Copy what you need into your drive. Deleting this folder deletes their files for good.
        </p>
      ) : null}
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => {
          add(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
      {current.items.length ? (
        <ItemList items={current.items} view={view} actions={actions} label={`In ${atRoot && drive ? (drive.kind === "personal" ? "My drive" : drive.name) : current.folder.name}`} />
      ) : (
        <EmptyState
          icon="folder"
          title={atRoot && drive?.kind === "personal" ? "Your drive is empty" : "This folder is empty"}
          body={writable ? (phone ? "Add files with New." : "Drop files here, or use New.") : "Nothing has been added here yet. Ask whoever shared it if you need to add files."}
          action={
            writable ? (
              <Button icon="upload" onClick={() => input.current?.click()}>
                Upload files
              </Button>
            ) : undefined
          }
        />
      )}
      {drive && atRoot ? (
        <div className="drive-foot">
          <Quota quota={drive.quota} />
          {drive.role !== "viewer" ? <Link to={paths.trash(drive.kind === "personal" ? "personal" : drive.id)}>Trash</Link> : null}
        </div>
      ) : null}
      {drop.over ? (
        <div className="drive-drop__hint" aria-hidden="true">
          Drop to upload to {atRoot && drive ? (drive.kind === "personal" ? "My drive" : drive.name) : current.folder.name}
        </div>
      ) : null}
      {actions.dialogs}
      {creating ? (
        <NewFolderDialog
          driveId={current.folder.drive_id}
          parentId={current.folder.id}
          onClose={() => setCreating(false)}
          onCreated={() => {
            setCreating(false);
            setRound((n) => n + 1);
            changed();
          }}
        />
      ) : null}
      {members && drive ? <DriveMembersDialog drive={drive} onClose={() => setMembers(false)} /> : null}
      <Sheet open={adding} onClose={() => setAdding(false)} title="Add to this folder">
        <ul className="drive-sheet" role="list">
          <li>
            <button
              type="button"
              className="ui-menu-item drive-sheet__item"
              onClick={() => {
                setAdding(false);
                input.current?.click();
              }}
            >
              Upload files
            </button>
          </li>
          <li>
            <button
              type="button"
              className="ui-menu-item drive-sheet__item"
              onClick={() => {
                setAdding(false);
                setCreating(true);
              }}
            >
              New folder
            </button>
          </li>
          {NEW_KINDS.map((kind) => (
            <li key={kind.id}>
              <button
                type="button"
                className="ui-menu-item drive-sheet__item"
                onClick={() => {
                  setAdding(false);
                  void make(kind);
                }}
              >
                {kind.label}
              </button>
            </li>
          ))}
        </ul>
      </Sheet>
    </div>
  );
}
