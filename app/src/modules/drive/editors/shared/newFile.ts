// New > Document, Spreadsheet or Presentation: a blank file ("Untitled document.docx", numbered while the name
// is taken) uploaded into the folder like any other upload, then opened in its editor.
import type { DriveItem } from "../../types";
import type { UploadQueue } from "../../upload";
import type { NewKind } from "../index";
import { type Folder, uploadNew } from "./files";

/** Makes a blank file of `kind` in `folder` through `queue` and answers the file. */
export async function createBlank(kind: NewKind, folder: Folder, queue: UploadQueue): Promise<DriveItem> {
  const blob = await kind.blank();
  return uploadNew(queue, blob.type ? blob : new Blob([blob], { type: kind.mime }), kind.name, folder);
}
