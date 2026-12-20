// The two calls a file's room has beside its socket (contract/drive.md, Live editing). One gets the content the room
// is built on, which every editor opens. The other makes a new version of the file now, written by the server
// from the room.
import { ApiError, activeTransport, parseResponse } from "../../../../api/client";
import { DRIVE_ROOT } from "../../api";
import type { DriveItem } from "../../types";

/** What a save gave: the new version, or (the file had changed outside the room) the copy the room's content went to. */
export interface SaveResult {
  saved: boolean;
  item: DriveItem | null;
  copy: DriveItem | null;
}

const livePath = (id: string, what: "base" | "save") => `${DRIVE_ROOT}/items/${encodeURIComponent(id)}/live/${what}`;

async function send(method: string, path: string, headers: Record<string, string>, body?: Uint8Array) {
  try {
    return await activeTransport().request(method, path, headers, body);
  } catch (error) {
    throw new ApiError(0, "network_error", error instanceof Error ? error.message : String(error), "Check that the server is reachable.");
  }
}

/** `drive.live_base`: the file content the room is built on (its seed). */
export async function liveBase(id: string): Promise<Uint8Array> {
  const response = await send("GET", livePath(id, "base"), { Accept: "*/*" });
  if (response.status >= 200 && response.status < 300) return response.body;
  return parseResponse<never>(response);
}

/** `drive.live_save`: the server writes the room into the file as a new version now. */
export async function liveSave(id: string): Promise<SaveResult> {
  return parseResponse<SaveResult>(await send("POST", livePath(id, "save"), { Accept: "application/json" }));
}
