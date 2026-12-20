// Holds a Drive file's live room while the frame is mounted, as a Docs page holds its own. It holds the doc,
// its disk copy, the room's state (for the Saved word) and this window's presence (name, room colour, editing
// or viewing). It also holds the facts the server keeps in the room's `omz` map. A room that now serves another
// document (it started over from the file: REPLACED) is opened again.
import { useEffect, useRef, useState } from "react";

import { ApiError } from "../../../../api/client";
import { claimRoomColor } from "../../../../live/colors";
import { NO_ACCESS, NOT_FOUND, REPLACED, SIGNED_OUT } from "../../../../live/codes";
import type { LiveState } from "../../../../live/provider";
import type { LiveDoc as HeldRoom } from "../../../../live/rooms";
import { driveApi } from "../../api";
import type { DriveItem } from "../../types";
import { clearRefusal, noteRefused, otherAddress } from "./refusal";
import { fileRooms, fileSocket, type LiveDoc, OMZ_MAP, readFacts, type RoomFacts, roomIdOf, sameFacts } from "./room";

export interface Person {
  id: string;
  name: string;
  email: string;
}

export interface FileRoom {
  live: LiveDoc | null;
  /** The room's state as the frame reads it; its `saving` and `unsent` may be behind (RoomSavedWord follows those). */
  state: LiveState | null;
  facts: RoomFacts;
  /** The room synced and the server described it (or, offline, this computer's copy holds the file). */
  ready: boolean;
  /** Bumped each time the room is opened again for a new document (the file changed outside it). */
  opening: number;
}

const REFUSED: Record<number, number> = { 401: SIGNED_OUT, 403: NO_ACCESS, 404: NOT_FOUND };

/**
 * A socket that never opened: the item's read says whether the person was refused (401/403/404) or the network failed.
 * When the read succeeds, the server refused the socket itself (refusal.ts).
 * Refused for this page's address, it is refused on every try, so the room stops trying (`stop`).
 * A later socket may have got in while the reads ran (`live`): this refusal is then over and is not noted.
 */
async function refusalOf(itemId: string, stop: () => void, live: () => boolean): Promise<number | null> {
  try {
    await driveApi.item(itemId);
  } catch (error) {
    return error instanceof ApiError ? (REFUSED[error.status] ?? null) : null;
  }
  const at = await otherAddress();
  if (live()) return null;
  noteRefused(itemId, at);
  if (at !== null) stop();
  return null;
}

let listening = false;
function listenOnline() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("online", () => fileRooms.nudge());
}

/**
 * Whether two room states read the same for the frame. Saving, unsent edits and retries move on every keystroke;
 * the Saved word follows those itself (RoomSavedWord).
 */
const sameForFrame = (a: LiveState | null, b: LiveState): boolean =>
  a !== null && a.status === b.status && a.synced === b.synced && a.readOnly === b.readOnly && a.gone === b.gone && a.goneAsked === b.goneAsked && a.busy === b.busy && a.refused === b.refused && a.resyncing === b.resyncing;

/**
 * Takes a file's room as its frame holds it.
 * An open the page starts ahead takes it the same way and lets it go at once.
 * The frame then takes the same room within the rooms' grace, on the same socket.
 */
export function holdRoom(itemId: string, owner: string, readOnly: boolean): HeldRoom {
  listenOnline();
  const room: { held?: HeldRoom } = {};
  room.held = fileRooms.acquire(roomIdOf(itemId), {
    connect: fileSocket(),
    readOnly,
    owner,
    probe: () =>
      refusalOf(
        itemId,
        () => room.held?.provider.disconnect(),
        () => room.held?.provider.current.status === "live",
      ),
    // 4409: the person's level on the file changed; read it again (true: read-only now).
    onLevelChanged: () => driveApi.item(itemId).then((now) => !now.can_edit),
  });
  return room.held;
}

const NO_FACTS: RoomFacts = { epoch: null, kind: null, etag: null, dirty: false, savedAt: null, leader: null, seeded: false, kept: null };

export function useFileRoom(item: DriveItem, me: Person, canEdit: boolean): FileRoom {
  const [live, setLive] = useState<LiveDoc | null>(null);
  const [state, setState] = useState<LiveState | null>(null);
  const [facts, setFacts] = useState<RoomFacts>(NO_FACTS);
  const [opening, setOpening] = useState(0);
  const readOnly = !canEdit;
  const openedReadOnly = useRef(readOnly);

  useEffect(() => {
    // The level at open; a change follows below without a new room.
    const held = holdRoom(item.id, me.id, openedReadOnly.current);
    const map = held.doc.getMap<unknown>(OMZ_MAP);
    // What the frame was last given: an unchanged value schedules no render at all.
    let givenFacts: RoomFacts | null = null;
    let givenState: LiveState | null = null;
    const readNow = () => {
      const next = readFacts(held.doc);
      if (givenFacts && sameFacts(givenFacts, next)) return;
      givenFacts = next;
      setFacts(next);
    };
    const stateNow = (next: LiveState) => {
      if (sameForFrame(givenState, next)) return;
      givenState = { ...next };
      setState(givenState);
    };
    // oxlint-disable-next-line react/set-state-in-effect -- the room was just taken; its state starts here
    setLive(held);
    stateNow(held.provider.current);
    readNow();
    map.observe(readNow);
    const off = held.onChange((next) => (next.gone === REPLACED ? setOpening((n) => n + 1) : (stateNow(next), readNow())));
    return () => {
      off();
      map.unobserve(readNow);
      held.release();
      setLive(null);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `opening` opens the room again after a REPLACED
  }, [item.id, me.id, opening]);

  useEffect(() => {
    if (live && live.provider.levelReadOnly !== readOnly) live.provider.setReadOnly(readOnly);
  }, [live, readOnly]);

  // A refusal lasts while the room's sockets are refused, and only while its frame is there.
  const status = state?.status ?? null;
  useEffect(() => {
    if (status === "live") clearRefusal(item.id);
  }, [status, item.id]);
  useEffect(() => () => clearRefusal(item.id), [item.id]);

  // A hidden tab lets its room go after a while, as a Docs page does; shown again, it rejoins.
  useEffect(() => {
    if (!live || typeof document === "undefined") return undefined;
    const seen = () => live.provider.setVisible(document.visibilityState !== "hidden");
    seen();
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, [live]);

  // Presence: who this window is, in the person's room colour, editing or viewing.
  const mode = canEdit && !state?.readOnly ? "editing" : "viewing";
  useEffect(() => {
    if (!live) return;
    const aw = live.provider.awareness;
    const now = (aw.getLocalState()?.user ?? {}) as Record<string, unknown>;
    const mine = now.id === me.id ? now : {};
    aw.setLocalStateField("user", { ...mine, id: me.id, name: me.name, email: me.email, mode });
  }, [live, me.id, me.name, me.email, mode]);
  useEffect(() => (live ? claimRoomColor(live.provider.awareness, me.id) : undefined), [live, me.id]);

  const ready = !!live && facts.epoch !== null && (!!state?.synced || live.synced());
  return { live, state, facts, ready, opening };
}
