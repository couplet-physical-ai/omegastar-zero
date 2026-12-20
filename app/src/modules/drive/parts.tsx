// Small pieces every Drive screen uses: file icons and thumbnails and the actions button (a menu, or a bottom sheet
// on phones). Also a yes/no dialog that keeps its error, the error line, and downloads.
import { type ReactNode, useState } from "react";
import { File, FileArchive, FileAudio, FileImage, FileSpreadsheet, FileText, FileVideo, Folder, FolderUser, type LucideIcon, Presentation } from "lucide-react";

import { api } from "../../api/client";
import { openExternal } from "../../api/external";
import { inTauri } from "../../api/tauri";
import { useAuthedSrc } from "../../api/useAuthedSrc";
import { Button, cx, Dialog, Icon, IconButton, Menu, type MenuEntry, Sheet, StatusDot } from "../../ui";
import { driveApi, errorText, previewPath } from "./api";
import { type FileType, fileType, QUOTA_WORDS, quotaText } from "./format";
import { useDrive } from "./state";
import type { DriveItem, DriveQuota } from "./types";

const ICONS: Record<FileType, LucideIcon> = {
  folder: Folder,
  image: FileImage,
  pdf: FileText,
  text: FileText,
  document: FileText,
  spreadsheet: FileSpreadsheet,
  presentation: Presentation,
  video: FileVideo,
  audio: FileAudio,
  archive: FileArchive,
  file: File,
};

/** The icon of an item's kind; a hand-over folder has its own. */
export function FileIcon({ item, size = 18 }: { item: Pick<DriveItem, "kind" | "name" | "mime_type"> & { handover?: DriveItem["handover"] }; size?: number }) {
  const type = fileType(item);
  const Glyph = item.handover ? FolderUser : ICONS[type];
  return (
    <span className={cx("drive-icon", `drive-icon--${type}`)} aria-hidden="true">
      <Glyph size={size} strokeWidth={1.75} />
    </span>
  );
}

/** The engine's picture of an item, or its icon while there is none. */
export function Thumb({ item, size = 256 }: { item: DriveItem; size?: number }) {
  const src = useAuthedSrc(item.has_preview ? previewPath(item.id, size) : null);
  const [broken, setBroken] = useState<string | null>(null);
  if (!src || broken === src) {
    return (
      <span className="drive-thumb drive-thumb--icon">
        <FileIcon item={item} size={32} />
      </span>
    );
  }
  return (
    <span className="drive-thumb">
      <img src={src} alt="" loading="lazy" decoding="async" onError={() => setBroken(src)} />
    </span>
  );
}

/** An item's actions: a menu on wide screens, a bottom sheet on phones. */
export function Actions({ label, title, entries, variant = "ghost" }: { label: string; title: string; entries: readonly MenuEntry[]; variant?: "ghost" | "default" }) {
  const { phone } = useDrive();
  const [open, setOpen] = useState(false);
  if (!entries.length) return null;
  if (!phone) return <Menu items={entries} renderTrigger={(props) => <IconButton {...props} icon="more" size="sm" variant={variant} label={label} />} />;
  return (
    <>
      <IconButton icon="more" size="sm" variant={variant} label={label} aria-haspopup="dialog" onClick={() => setOpen(true)} />
      <Sheet open={open} onClose={() => setOpen(false)} title={title}>
        <ul className="drive-sheet" role="list">
          {entries.map((entry, index) => {
            if (entry.kind === "separator") return <li key={index} className="drive-sheet__sep" role="separator" />;
            if (entry.kind === "label") return null;
            return (
              <li key={index}>
                <button
                  type="button"
                  className={cx("ui-menu-item drive-sheet__item", entry.danger && "ui-menu-item--danger")}
                  onClick={() => {
                    setOpen(false);
                    entry.onSelect();
                  }}
                >
                  {entry.icon ? <Icon name={entry.icon} size={16} /> : null}
                  {entry.label}
                </button>
              </li>
            );
          })}
        </ul>
      </Sheet>
    </>
  );
}

/** A failure the person can act on, with an optional retry. */
export function ErrorLine({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  return (
    <p className="drive-error" role="alert">
      <span>{children}</span>
      {onRetry ? (
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
      ) : null}
    </p>
  );
}

export interface ConfirmProps {
  title: string;
  children?: ReactNode;
  confirm: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

/** A yes/no dialog that stays open with the server's reason when the action fails. */
export function Confirm({ title, children, confirm, danger = false, onConfirm, onClose }: ConfirmProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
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
      role={danger ? "alertdialog" : "dialog"}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant={danger ? "danger" : "primary"} busy={busy} onClick={() => void run()}>
            {confirm}
          </Button>
        </>
      }
    >
      <div className="drive-stack">
        {children}
        {error ? <ErrorLine>{error}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}

/**
 * Downloads an item (a folder as a zip) through a short-lived link, so the bytes never pass through the app.
 * The web opens it in place; the desktop and phone apps hand it to the system browser.
 */
export async function download(item: Pick<DriveItem, "id" | "name">, versionId?: string): Promise<void> {
  const link = await driveApi.link(item.id, versionId);
  if (inTauri()) {
    await openExternal(link.url);
    return;
  }
  const anchor = document.createElement("a");
  anchor.href = api.url(link.url);
  anchor.download = item.name;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}

/** Who changed it and when, in one short line. */
export function changedLine(item: Pick<DriveItem, "modified_at" | "modified_by">, when: string): string {
  if (!when) return item.modified_by ?? "";
  return item.modified_by ? `${when} by ${item.modified_by}` : when;
}

/** How much of a drive is used, as plain text; a word beside it once it fills up. */
export function Quota({ quota }: { quota: DriveQuota }) {
  const words = QUOTA_WORDS[quota.state];
  return (
    <p className="drive-quota">
      <span>{quotaText(quota)}</span>
      {words ? <StatusDot tone={words.tone} label={words.label} /> : null}
    </p>
  );
}
