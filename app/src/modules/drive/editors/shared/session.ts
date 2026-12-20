// What an open file does besides showing its editor (contract/drive.md, Live editing): it holds the file's room
// (useFileRoom) and reads the content the room is built on. Every editor opens that content: slides take
// their masters and themes from it, spreadsheets their theme. It also follows what the server keeps in the room's `omz`
// map.
//
// The server writes every room into its file. Word and spreadsheet rooms are filled by the server too; slide and PDF
// rooms by the editor the server elects (`leader`), which says so through `seeded()`. When the file changed outside
// the room, the server keeps the room's unsaved content as a copy file. The room starts over from the file,
// and its map names the copy (`kept`); one plain line says so.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useToast } from "../../../../ui";
import { driveApi, earlyKey, errorText, takeEarly } from "../../api";
import type { DriveItem } from "../../types";
import { liveBase, liveSave, type SaveResult } from "./liveApi";
import { markSeeded } from "./room";
import { markOpen } from "./timing";
import type { OfficeEditorApi } from "./types";
import { type FileRoom, type Person, useFileRoom } from "./useFileRoom";

/** How long Close, Download and Make a copy wait for a new version before they go on. */
export const LEAVE_WAIT_MS = 10_000;

/** The content the room is built on, for one document of the room. */
interface Loaded {
  key: string;
  bytes: Uint8Array;
}

export interface FileSession {
  room: FileRoom;
  loaded: Uint8Array | null;
  /**
   * The content for an editor that opens early: the first read as soon as it is back, then `loaded`.
   * It does not wait for the room to name its document.
   * When the room names it, the same bytes stay the same array.
   */
  bytes: Uint8Array | null;
  loadError: unknown;
  retryLoad(): void;
  /** This window fills the room (the editor's `seeder`): the elected editor of a room nobody filled yet. */
  seeder: boolean;
  seeded(): void;
  /** The room is not filled yet and another window is on it. */
  waitingForSeed: boolean;
  /** The editor may mount: the room is there, the content is read, and the room is filled or this window fills it. */
  mountable: boolean;
  api: OfficeEditorApi | null;
  setApi(api: OfficeEditorApi | null): void;
  /** A new version now; resolves when it is written, or after `waitMs` ("busy"); null when there is nothing to do. */
  save(waitMs: number, force?: boolean): Promise<SaveResult | "busy" | "unready" | null>;
  /** The copy file the room's unsaved content went to when the file changed outside the room. */
  kept: { id: string; name: string } | null;
  clearKept(): void;
  /** Reads the file again (its size, change time and version) and hands it to `onItem`. */
  refresh(): Promise<void>;
}

interface Options {
  item: DriveItem;
  me: Person;
  canEdit: boolean;
  /** The file as the server has it after a save. */
  onItem(item: DriveItem): void;
  /** Something in Drive changed (open lists reload). */
  changed(): void;
}

/** An etag without its weak mark and quotes, so a header's and a listing's spelling compare equal. */
const bareEtag = (etag: string | null | undefined): string => (etag ?? "").trim().replace(/^W\//u, "").replaceAll('"', "");

const withTimeout = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> =>
  Promise.race([promise, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);

export function useFileSession({ item, me, canEdit, onItem, changed }: Options): FileSession {
  const toast = useToast();
  const room = useFileRoom(item, me, canEdit);
  const { facts } = room;
  const doc = room.live?.doc ?? null;
  const self = room.live?.provider.awareness.clientID ?? null;

  // What callbacks read (never during render).
  const latest = useRef({ item, onItem, changed, toast, doc, facts, canEdit });
  useLayoutEffect(() => {
    latest.current = { item, onItem, changed, toast, doc, facts, canEdit };
  });

  // The content the room is built on, read for each document the room holds (a new one after it started over).
  const [loadRound, setLoadRound] = useState(0);
  const [read, setRead] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const key = facts.epoch === null ? null : `${item.id}/${loadRound}/${facts.epoch}`;
  // The first read starts together with the room and does not wait for it to sync. The room's first document
  // is the file as it is now.
  // A room that starts over, and Try again, read again.
  const early = useRef<{ id: string; bytes: Promise<Uint8Array> | null } | null>(null);
  // The first read once it is back, and the document key it was given to (null until the room named one).
  const [firstRead, setFirstRead] = useState<{ id: string; bytes: Uint8Array } | null>(null);
  const [firstKey, setFirstKey] = useState<string | null>(null);
  useEffect(() => {
    if (early.current?.id === item.id) return;
    const id = item.id;
    // A direct link started the read with the page's readiness probe (editors.ts, startOpen).
    const bytes = takeEarly(earlyKey.bytes(id), () => liveBase(id));
    bytes.then(
      (got) => {
        markOpen("bytes", id);
        setFirstRead({ id, bytes: got });
      },
      () => undefined,
    );
    early.current = { id, bytes };
  }, [item.id]);
  useEffect(() => {
    if (key === null) return;
    let on = true;
    const id = latest.current.item.id;
    const first = early.current?.id === id ? early.current.bytes : null;
    if (first) {
      early.current = { id, bytes: null };
      setFirstKey(key);
    }
    (first ?? liveBase(id)).then(
      (bytes) => on && (setRead({ key, bytes }), setLoadError(null)),
      (error: unknown) => on && setLoadError(error),
    );
    return () => {
      on = false;
    };
  }, [key]);
  const loaded = read?.key === key ? read.bytes : null;
  // The first read fits until the room names a document other than the one it was given to.
  const firstFits = firstRead?.id === item.id && (key === null || firstKey === null || firstKey === key);
  const bytes = loaded ?? (firstFits ? firstRead.bytes : null);

  // Filling: the editor the server elected, in a room nobody filled yet (the server sets `leader` only on rooms it
  // does not fill itself). Once elected, this window stays the one that filled this document.
  const elected = room.ready && canEdit && !facts.seeded && facts.leader !== null && facts.leader === self;
  const [filler, setFiller] = useState<string | null>(null);
  if (elected && facts.epoch !== filler) setFiller(facts.epoch);
  const seeder = elected || (filler !== null && filler === facts.epoch);
  const seeded = useCallback(() => {
    if (latest.current.doc) markSeeded(latest.current.doc);
  }, []);

  const [api, setApi] = useState<OfficeEditorApi | null>(null);

  // The file as the server has it now. The server writes the room into the file on its own: after a quiet spell,
  // when the last person leaves, or on someone else's Save version now. It says so in the room's map (`etag`,
  // `savedAt`). The frame
  // and Version history then read the file again, so its size and change time are this version's, not the opening's.
  const reads = useRef(0);
  const refresh = useCallback(async () => {
    const id = latest.current.item.id;
    reads.current += 1;
    const round = reads.current;
    try {
      const now = await driveApi.item(id);
      if (round === reads.current && now.id === latest.current.item.id) latest.current.onItem(now);
    } catch {
      // The file keeps what it showed; the next save or Version history reads it again.
    }
  }, []);
  const mark = facts.epoch === null ? null : `${facts.epoch}|${facts.etag ?? ""}|${facts.savedAt ?? ""}`;
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (mark === null) return;
    const was = seen.current;
    seen.current = mark;
    const { item: file, facts: said } = latest.current;
    // First sight: the room may have saved since the file was read. After that, every save the room reports.
    const stale = was === null ? said.etag !== null && bareEtag(said.etag) !== bareEtag(file.etag) : was !== mark;
    if (stale) void refresh();
  }, [mark, refresh]);

  // The copy file the room's content went to: named by the room after it started over, or by a save's answer.
  const [copy, setCopy] = useState<DriveItem | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const named = facts.kept ?? (copy ? { id: copy.id, name: copy.name } : null);
  const kept = named && named.id !== dismissed ? named : null;

  /** One save at a time from this window. */
  const running = useRef<Promise<SaveResult | "unready" | null> | null>(null);
  const saveOnce = useCallback(async (force: boolean): Promise<SaveResult | "unready" | null> => {
    const { item: file, doc: now, facts: said, canEdit: may } = latest.current;
    if (!now || !may || said.epoch === null) return "unready";
    if (!force && !said.dirty) return null;
    const result = await liveSave(file.id);
    if (result.item) latest.current.onItem(result.item);
    if (result.copy) setCopy(result.copy);
    latest.current.changed();
    return result;
  }, []);
  const save = useCallback(
    (waitMs: number, force = false): Promise<SaveResult | "busy" | "unready" | null> => {
      const run = (running.current ??= saveOnce(force)
        .catch((error: unknown) => {
          latest.current.toast({ message: "A version of this file was not saved", hint: errorText(error), tone: "error" });
          return null;
        })
        .finally(() => {
          running.current = null;
        }));
      return withTimeout<SaveResult | "busy" | "unready" | null>(run, waitMs, "busy");
    },
    [saveOnce],
  );

  return {
    room,
    loaded,
    bytes,
    loadError,
    retryLoad: () => setLoadRound((n) => n + 1),
    seeder,
    seeded,
    waitingForSeed: room.ready && !facts.seeded && !seeder,
    // A viewer opens at once: in a room nobody filled yet its editor shows the file until someone does.
    mountable: room.ready && loaded !== null && (facts.seeded || seeder || !canEdit),
    api,
    setApi,
    save,
    kept,
    clearKept: () => setDismissed(named?.id ?? null),
    refresh,
  };
}
