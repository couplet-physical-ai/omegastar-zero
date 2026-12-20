// A Drive file's live room: the same engine as a Docs page (src/live: sync, presence, Saved, reconnect, the disk
// copy), with the file's own room path. What only a file room has lives in the room's `omz` map, which the server
// writes (contract: Live editing in contract/drive.md). The map says which document the room holds and whether it
// was filled from the file yet and by whom. It also holds the changes the file lacks and the copy file a re-seed kept
// them in. Editors write
// only `seeded`.
import type * as Y from "yjs";

import { inTauri } from "../../../../api/tauri";
import { createLiveRooms, type LiveDoc } from "../../../../live/rooms";
import { browserSocketAt, type SocketFactory, tauriRelay } from "../../../../live/socket";
import { DRIVE_ROOT } from "../../api";

/** The room's own map, written by the server. */
export const OMZ_MAP = "omz";

/** What the room's `omz` map says. */
export interface RoomFacts {
  /** The document the room holds (a re-seed makes a new one); null until the server wrote the map. */
  epoch: string | null;
  kind: string | null;
  /** The file version the room's next save replaces. */
  etag: string | null;
  /** The room holds changes the file lacks. */
  dirty: boolean;
  /** When the room was last written into the file (a new version); null before the first save. */
  savedAt: string | null;
  /** The presence client id of the editor elected to fill a room the server does not fill itself. */
  leader: number | null;
  /** The room holds the file (the server's rooms from the start; the others once their leader filled them). */
  seeded: boolean;
  /** The room started over from the file, and the changes the file lacked went to this copy file. */
  kept: { id: string; name: string } | null;
}

const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

function keptFile(value: unknown): RoomFacts["kept"] {
  if (!value || typeof value !== "object") return null;
  const { id, name } = value as { id?: unknown; name?: unknown };
  return typeof id === "string" && typeof name === "string" ? { id, name } : null;
}

export function readFacts(doc: Y.Doc): RoomFacts {
  const map = doc.getMap<unknown>(OMZ_MAP);
  return {
    epoch: text(map.get("epoch")),
    kind: text(map.get("kind")),
    etag: text(map.get("etag")),
    dirty: map.get("dirty") === true,
    savedAt: text(map.get("savedAt")),
    leader: num(map.get("leader")),
    seeded: map.get("seeded") === true,
    kept: keptFile(map.get("kept")),
  };
}

export const sameFacts = (a: RoomFacts, b: RoomFacts): boolean =>
  a.epoch === b.epoch && a.kind === b.kind && a.etag === b.etag && a.dirty === b.dirty && a.savedAt === b.savedAt && a.leader === b.leader && a.seeded === b.seeded && a.kept?.id === b.kept?.id && a.kept?.name === b.kept?.name;

/** The leader says it filled the room from the file. */
export function markSeeded(doc: Y.Doc): void {
  const map = doc.getMap<unknown>(OMZ_MAP);
  if (map.get("seeded") !== true) doc.transact(() => map.set("seeded", true));
}

/** `GET /api/v1/drive/items/{id}/live?ack=1`: the file's room, the Docs room protocol with acknowledgements. */
export const roomPath = (itemId: string): string => `${DRIVE_ROOT}/items/${encodeURIComponent(itemId)}/live?ack=1`;

/** The room id the engine keys disk copies by: kept apart from Docs page ids. */
export const roomIdOf = (itemId: string): string => `drive:${itemId}`;
const itemIdOf = (roomId: string): string => (roomId.startsWith("drive:") ? roomId.slice("drive:".length) : roomId);
const pathOf = (roomId: string): string => roomPath(itemIdOf(roomId));

let override: SocketFactory | null = null;

/** Tests and the local harness put their own room server here (null: the real one). */
export function setFileSocket(factory: SocketFactory | null): void {
  override = factory;
}

/** This window's way to the room: the browser's socket on the web, the Rust relay in the desktop and phone apps. */
export function fileSocket(): SocketFactory {
  if (override) return override;
  if (typeof window !== "undefined" && inTauri()) return tauriRelay((roomId) => ({ page: itemIdOf(roomId), path: pathOf(roomId) }));
  return browserSocketAt(pathOf);
}

/** The file rooms of this window. */
export const fileRooms = createLiveRooms({
  // A disk copy opens at once when it holds the file.
  hasContent: (doc) => readFacts(doc).seeded,
  // An editor's content is its library's own; there is no text to offer. Unsent changes stay in the disk copy.
  keptText: () => null,
  replacedWhy: "This file's content was replaced since this computer kept them, so they weren't added to it.",
});

export type { LiveDoc };
