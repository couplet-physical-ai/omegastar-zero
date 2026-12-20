// New files through the page's upload queue, the same path as any upload, so they show in the uploads panel
// and resume like one. They are named "Untitled document.docx", "Untitled document (2).docx" and on.
import { nextFreeName } from "../../format";
import type { DriveItem } from "../../types";
import type { UploadQueue, UploadTask } from "../../upload";

/** How long a new file may take to upload before the caller stops waiting (the upload itself goes on). */
export const NEW_FILE_WAIT_MS = 60_000;

/** Where a new file goes, and the names already there (to number a taken one). */
export interface Folder {
  /** A drive id, or `personal`. */
  driveId: string;
  /** The folder's id (null: the drive's root). */
  parentId: string | null;
  names?: readonly string[];
}

/** The first free name among `taken` names: `name` itself, else "name (2).ext" and on. */
export function freeName(name: string, taken: Iterable<string>): string {
  const names = new Set([...taken].map((one) => one.toLowerCase()));
  const isTaken = (candidate: string) => names.has(candidate.toLowerCase());
  return isTaken(name) ? nextFreeName(name, isTaken) : name;
}

/** Waits for the queue's task `key`: its item once done; a taken name is numbered and tried again. */
function settle(queue: UploadQueue, key: string, wanted: string, taken: Set<string>): Promise<DriveItem> {
  return new Promise((resolve, reject) => {
    let renamed = 0;
    // A rename passes through the queue's listeners before its retry clears the conflict: not a second conflict.
    let renaming = false;
    const finish = (error: Error | null, item?: DriveItem) => {
      clearTimeout(timer);
      off();
      if (error) reject(error);
      else resolve(item as DriveItem);
    };
    const timer = setTimeout(() => finish(new Error("The file is still uploading. It shows up in the folder when it is done.")), NEW_FILE_WAIT_MS);
    const check = () => {
      const task: UploadTask | undefined = queue.snapshot().find((one) => one.key === key);
      if (!task || renaming) return;
      if (task.state === "done" && task.item) finish(null, task.item);
      else if (task.state === "conflict" && renamed < 5) {
        renamed += 1;
        taken.add(task.name);
        renaming = true;
        try {
          queue.rename(key, freeName(wanted, taken));
        } finally {
          renaming = false;
        }
      } else if (task.state === "failed" || task.state === "canceled" || task.state === "conflict") finish(new Error(task.error ?? "The file was not made."));
    };
    const off = queue.subscribe(check);
    check();
  });
}

/** Uploads `blob` as a new file named `name` (numbered while taken) into `folder`, and answers the file. */
export async function uploadNew(queue: UploadQueue, blob: Blob, name: string, folder: Folder): Promise<DriveItem> {
  const taken = new Set(folder.names ?? []);
  const free = freeName(name, taken);
  queue.add([new File([blob], free, { type: blob.type })], folder.driveId, folder.parentId);
  const mine = queue
    .snapshot()
    .filter((task) => task.name === free && task.driveId === folder.driveId && task.parentId === folder.parentId)
    .at(-1);
  if (!mine) throw new Error("The file was not queued.");
  return settle(queue, mine.key, name, taken);
}
