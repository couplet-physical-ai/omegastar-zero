// What a live room's status line says, the same in every module. Saved shows only once the room confirmed this
// window's changes (saved.ts), never because a socket is open. Then comes what needs the person (their level, a shut
// room, too many tabs) before "Not saved", and then plain offline.

import type { LiveState } from "./provider";

/** The save word for each Saving state. */
export const SAVING_WORD = { pending: "Saving", saved: "Saved", behind: "Not saved, reconnecting", lost: "Not saved", unknown: "Not confirmed" } as const;

export const NOT_SAVED_TIP = "The server hasn't stored your latest edits. Omega Star keeps sending them; they're kept on this computer meanwhile.";
export const UNCONFIRMED_TIP = "This Omega Star server doesn't confirm what it stores, so it can't say your edits are saved. They're kept on this computer.";
export const NO_NETWORK_TIP = "No connection; kept on this computer. They're sent when the connection is back.";
export const OFFLINE_TIP = "Your edits are kept on this computer and sync when the connection is back.";

export type RoomWord = "level" | "gone" | "busy" | "notSaved" | "saving" | "offline";

/** Which word the status says, first match wins (`canEdit`: the person's own level allows editing). */
export function liveWord(state: LiveState | null, canEdit: boolean): RoomWord {
  if (!canEdit) return "level";
  if (state?.status === "gone") return "gone";
  if (state?.busy) return "busy";
  if (state?.refused !== undefined) return "notSaved";
  if (state?.readOnly) return "level";
  if (state?.saving === "behind" || state?.saving === "lost") return "notSaved";
  return !state || state.status === "live" || state.status === "connecting" ? "saving" : "offline";
}
