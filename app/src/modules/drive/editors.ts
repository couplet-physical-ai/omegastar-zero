// In-app editors, keyed by file type. Opening a file asks `editorFor`. A file with an editor opens straight into it
// (editors/shared: the live room and the toolbar; the room is written into the file as new versions). Everything
// else opens its preview. The editors register themselves in editors/index.ts, each loaded only when a file
// of its type opens.
import type { ComponentType, LazyExoticComponent } from "react";

import { ApiError, activeTransport, parseResponse } from "../../api/client";
import { beforeScreens, DRIVE_ROOT, driveApi, earlyKey, startEarly } from "./api";
import { liveBase } from "./editors/shared/liveApi";
import { holdRoom } from "./editors/shared/useFileRoom";
import { markOpen } from "./editors/shared/timing";
import type { OfficeEditorProps } from "./editors/shared/types";
import { extension } from "./format";
import type { DriveItem } from "./types";

export interface DriveEditor {
  id: string;
  /** The editor's name as people see it ("Document"). */
  name: string;
  /** MIME types (`application/vnd.oasis.opendocument.text`) and extensions with a dot (`.odt`) it opens. */
  types: readonly string[];
  /** Whether it may change the file; a viewer-only editor leaves this off. */
  edits: boolean;
  component: LazyExoticComponent<ComponentType<OfficeEditorProps>>;
  /** Starts loading the editor's code ahead of the click (a row under the pointer); the same chunk `component` loads. */
  preload?: () => Promise<unknown>;
  /**
   * The editor mounts as soon as its code and the file's bytes are in, beside the room's sync, and joins the room
   * when its `synced` prop turns true. Without it the editor mounts once the room has synced.
   */
  opensEarly?: boolean;
  /**
   * Starts what the editor needs besides its code, such as an engine, once a file of its type opens. Never on hover:
   * the frame calls it when it mounts, beside its code, the room and the file's content.
   */
  warm?: () => void;
}

const editors = new Map<string, DriveEditor>();

/** Registers an editor for its types; a later one for the same type wins. Answers a function that removes it. */
export function registerEditor(editor: DriveEditor): () => void {
  editors.set(editor.id, editor);
  return () => {
    if (editors.get(editor.id) === editor) editors.delete(editor.id);
  };
}

/** The editor for an item: by its MIME type first, then by its extension. Folders have none. */
export function editorFor(item: Pick<DriveItem, "kind" | "name" | "mime_type">): DriveEditor | null {
  if (item.kind !== "file") return null;
  const keys = [item.mime_type?.toLowerCase(), `.${extension(item.name)}`].filter((key): key is string => Boolean(key && key !== "."));
  const all = [...editors.values()].toReversed();
  for (const key of keys) {
    const found = all.find((editor) => editor.types.some((type) => type.toLowerCase() === key));
    if (found) return found;
  }
  return null;
}

/** Files with an editor whose rows were pointed at, touched or focused, by id, the latest last. */
const known = new Map<string, DriveItem>();
const KNOWN_MAX = 200;

const isItem = (item: Pick<DriveItem, "kind" | "name" | "mime_type"> | DriveItem): item is DriveItem => "id" in item && "drive_id" in item && "can_edit" in item;

/**
 * The file as its row showed it, if a row of it was pointed at, touched or focused.
 * A file opened from its row starts its editor with this while the file is read again.
 */
export function knownItem(id: string): DriveItem | null {
  return known.get(id) ?? null;
}

/** Forgets what a row showed of a file (the server refused it, or a test ends). */
export function forgetItem(id: string): void {
  known.delete(id);
}

/**
 * Starts loading the editor of `item`, if it has one (a pointer or a touch on its row, or focus).
 * A whole item is kept for `knownItem`.
 */
export function preloadEditor(item: Pick<DriveItem, "kind" | "name" | "mime_type"> | DriveItem): void {
  const editor = editorFor(item);
  if (!editor) return;
  if (isItem(item)) {
    known.delete(item.id);
    known.set(item.id, item);
    const oldest = known.keys().next();
    if (known.size > KNOWN_MAX && !oldest.done) known.delete(oldest.value);
  }
  void editor.preload?.().catch(() => undefined);
}

/** Starts loading the code of each editor that opens one of `items`, once per editor; never a file's content. */
export function preloadCode(items: readonly Pick<DriveItem, "kind" | "name" | "mime_type">[]): void {
  const wanted = new Set<DriveEditor>();
  for (const item of items) {
    const editor = editorFor(item);
    if (editor) wanted.add(editor);
  }
  for (const editor of wanted) void editor.preload?.().catch(() => undefined);
}

/** Starts what the editor of `item` needs to open it: its code and the file's content. Its frame warms its engine. */
function startEditor(item: DriveItem): void {
  const editor = editorFor(item);
  if (!editor) return;
  void editor.preload?.().catch(() => undefined);
  startEarly(earlyKey.bytes(item.id), () => liveBase(item.id));
}

/** Who opens a file: their id, and whether they may change files in Drive (`drive:write`). */
export interface Opener {
  id: string;
  write: boolean;
}

/**
 * Starts the file's room as its frame will hold it, at the level the frame will hold it at, and lets it go.
 * The frame takes it over within the rooms' grace.
 */
function startRoom(item: DriveItem, opener: Opener): void {
  const editor = editorFor(item);
  if (!editor) return;
  holdRoom(item.id, opener.id, !(item.can_edit && opener.write && editor.edits)).release();
}

/**
 * Starts opening the file `id` at a direct link, beside the page's readiness probe instead of after it.
 * The file's read starts at once. Its editor's code, the content and the room start when the read names its type.
 * A file a row showed starts its code and content at once.
 * Once Drive's screens are up, the file view asks for itself.
 */
export function startOpen(id: string, opener: Opener): void {
  if (!beforeScreens()) return;
  markOpen("open", id);
  const shown = knownItem(id);
  if (shown) startEditor(shown);
  startEarly(earlyKey.item(id), () =>
    driveApi.item(id).then((item) => {
      if (!shown) startEditor(item);
      startRoom(item, opener);
      return item;
    }),
  );
}

/** Reads a file's bytes through the transport (the desktop app has no cookies for a plain URL). */
export async function readContent(id: string): Promise<Uint8Array> {
  const path = `${DRIVE_ROOT}/items/${encodeURIComponent(id)}/content`;
  let response;
  try {
    response = await activeTransport().request("GET", path, { Accept: "*/*" });
  } catch (error) {
    throw new ApiError(0, "network_error", error instanceof Error ? error.message : String(error), "Check that the server is reachable.");
  }
  if (response.status >= 200 && response.status < 300) return response.body;
  return parseResponse<never>(response);
}
