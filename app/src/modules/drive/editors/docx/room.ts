// How a .docx joins its live room. Folio's binding (folio-core canonicalYjsRoom) uses the room's Y.Doc as
// a transport. Every editor opens the same .docx (the file at the version the room was filled from) and sends
// its edits to the room's inbox. One authority, which the server runs beside the room from that same file, sequences
// them into a journal that every editor replays. The room names the file it was filled from by its SHA-256
// (the "snapshot"); an editor holding other bytes cannot join it.
import type { CanonicalRoomCollaboration, CanonicalRoomConnection } from "@stll/folio-core/controller/canonicalRoomEditor";
import { openCanonicalYjsRoom } from "@stll/folio-core/controller/canonicalYjsRoom";
import { Result } from "better-result";
import type { Awareness } from "y-protocols/awareness";
import type * as Y from "yjs";

/** Why live editing stopped, in words for the person. */
export type Stop = "changed" | "broken";

/** This editor's actor id: its own per tab and file, the same after a reload (Folio hands it back its id lease). */
export function actorFor(person: string, file: string, storage: Pick<Storage, "getItem" | "setItem"> | null): string {
  const key = `omz.docx.actor:${file}`;
  const kept = storage?.getItem(key);
  if (kept) return kept;
  const actor = `${person || "guest"}:${crypto.randomUUID()}`;
  storage?.setItem(key, actor);
  return actor;
}

/** The colour Folio paints a person's caret in: only `#rrggbb` passes its check. */
export function caretColor(color: unknown): string {
  return typeof color === "string" && /^#[0-9a-f]{6}$/iu.test(color) ? color : "#5b6b7f";
}

/**
 * A viewer's connection: it follows the journal and the others' carets but writes nothing into the room
 * (the server refuses a viewer's writes). So its id lease is answered here, empty, and it never asks for more.
 */
function viewOnly(room: CanonicalRoomConnection): CanonicalRoomConnection {
  return {
    get snapshot() {
      return room.snapshot;
    },
    get headRev() {
      return room.headRev;
    },
    get connected() {
      return room.connected;
    },
    ...(room.presence ? { presence: room.presence } : {}),
    submit: (batch) => Promise.resolve({ type: "disconnected", opId: batch.opId }),
    subscribe: (afterRev, onSequenced) => room.subscribe(afterRev, onSequenced),
    onConnection: (listener) => room.onConnection(listener),
    grantIdLease: () => Promise.resolve(Result.ok({ blocks: [] })),
    renewIdLease: () => new Promise(() => {}),
    close: () => room.close(),
  };
}

export interface CollaborationOptions {
  doc: Y.Doc;
  awareness: Awareness;
  /** `canonicalSnapshotId` of the bytes this editor opened. */
  snapshot: string;
  actor: string;
  user: { name: string; color: string };
  readOnly: boolean;
  /** The room answered: the editor follows it (once per join). */
  onSynced: () => void;
  onStopped: (why: Stop) => void;
}

/** The `collaboration` Folio's editor joins: the room carried by the frame's `doc`, presence on its `awareness`. */
export function collaborationFor({ doc, awareness, snapshot, actor, user, readOnly, onSynced, onStopped }: CollaborationOptions): CanonicalRoomCollaboration {
  return {
    snapshot,
    actor,
    user,
    connect: () => {
      const room = openCanonicalYjsRoom({
        doc,
        snapshot,
        awareness,
        onError: (error) => {
          // A stray entry is refused by Folio and changes nothing; anything else ends live editing.
          if (error.reason === "snapshotMismatch") onStopped("changed");
          else if (error.reason !== "foreignJournalEntry" && error.reason !== "invalidAnswer") onStopped("broken");
        },
      });
      return readOnly ? viewOnly(room) : room;
    },
    onEvent: (event) => {
      if (event.type === "synced") onSynced();
      else if (event.type === "stopped") onStopped(event.error.reason === "snapshotMismatch" ? "changed" : "broken");
    },
  };
}
