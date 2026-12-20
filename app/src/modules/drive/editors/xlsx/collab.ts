// The spreadsheet library's own Yjs binding, joined to the live room the frame already holds. The library makes
// its session with its own Awareness, and `roomProvider` is the transport it asks for. The frame's doc is already
// synced, so the provider only carries the library's `presence` field between that Awareness and the frame's one.
import { PRESENCE_FIELD, createCollabSession, type CollabSession, type ProviderFactory, type SyncProvider } from "ooxml-core/collab";
import { isSharedWorkbookEmpty, sanitizeXlsxPresence, type XlsxPresence } from "ooxml-core/xlsx/collab";
import { type Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";

const BRIDGE = Symbol("xlsx-room-bridge");

interface AwarenessChange {
  added: number[];
  updated: number[];
  removed: number[];
}

/** A provider over the frame's room: always connected and synced, and it passes presence both ways. */
export function roomProvider(host: Awareness): ProviderFactory {
  return ({ awareness }): SyncProvider => {
    type Listener = (payload: never) => void;
    const listeners = new Map<string, Set<Listener>>();
    let open = false;
    const emit = (event: string, payload: unknown) => {
      for (const listener of listeners.get(event) ?? []) (listener as (value: unknown) => void)(payload);
    };
    const own = new Set([host.clientID, awareness.clientID]);
    const others = (ids: readonly number[]) => ids.filter((id) => !own.has(id));
    // Our cursor and selection: the library publishes them in its own Awareness; the frame's carries them out.
    const outward = ({ added, updated, removed }: AwarenessChange, origin: unknown) => {
      if (!open || origin === BRIDGE) return;
      if (![...added, ...updated, ...removed].includes(awareness.clientID)) return;
      // The frame took us out of the room (it set its local state to null): never bring that state back.
      if (host.getLocalState() === null) return;
      host.setLocalStateField(PRESENCE_FIELD, awareness.getLocalState()?.[PRESENCE_FIELD] ?? null);
    };
    // Everyone else's: from the frame's Awareness into the library's, renewals included so they do not time out.
    const inward = ({ added, updated, removed }: AwarenessChange) => {
      if (!open) return;
      const ids = others([...added, ...updated, ...removed]);
      if (ids.length) applyAwarenessUpdate(awareness, encodeAwarenessUpdate(host, ids), BRIDGE);
    };
    const detach = (): boolean => {
      if (!open) return false;
      open = false;
      host.off("update", inward);
      awareness.off("update", outward);
      if (host.getLocalState() !== null) host.setLocalStateField(PRESENCE_FIELD, null);
      return true;
    };
    const provider: SyncProvider = {
      get status() {
        return open ? "connected" : "disconnected";
      },
      get synced() {
        return open;
      },
      connect() {
        if (open) return;
        open = true;
        host.on("update", inward);
        awareness.on("update", outward);
        const present = others([...host.getStates().keys()]);
        if (present.length) applyAwarenessUpdate(awareness, encodeAwarenessUpdate(host, present), BRIDGE);
        if (awareness.getLocalState()?.[PRESENCE_FIELD]) outward({ added: [], updated: [awareness.clientID], removed: [] }, null);
        emit("status", "connected");
        emit("synced", true);
      },
      disconnect() {
        if (!detach()) return;
        emit("synced", false);
        emit("status", "disconnected");
      },
      // Leaving is not losing the connection: no status events, so the editor shows no "Connection lost".
      destroy() {
        listeners.clear();
        detach();
      },
      on(event, listener) {
        const set = listeners.get(event) ?? new Set<Listener>();
        set.add(listener as Listener);
        listeners.set(event, set);
        return () => set.delete(listener as Listener);
      },
    };
    // Open at once: the session reads `synced` right after creating us and opens its write gate.
    provider.connect();
    return provider;
  };
}

/** The room name the library wants (1-128 letters, digits, hyphens or underscores), from the file's id. */
export function roomIdFor(itemId: string): string {
  return `drive-${itemId.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 128);
}

export interface RoomUser {
  name: string;
  color?: string;
}

/** The person the frame set in its Awareness (`user: { id, name, color }`). */
export function frameUser(awareness: Awareness): RoomUser {
  const user = awareness.getLocalState()?.user as { name?: unknown; color?: unknown } | undefined;
  const name = typeof user?.name === "string" && user.name.trim() ? user.name : "Someone";
  return typeof user?.color === "string" ? { name, color: user.color } : { name };
}

/** The hex SHA-256 of a file's bytes, null where it cannot be computed (the room is then applied in full). */
export async function sha256Of(bytes: Uint8Array): Promise<string | null> {
  try {
    const { sha256 } = await import("hash-wasm");
    return await sha256(bytes);
  } catch {
    return null;
  }
}

/**
 * Whether the doc holds exactly what the server's seed wrote into an .xlsx room (the omz map's `seed`).
 * The editor must also have parsed exactly the bytes that seed came from: `parsed` is their SHA-256, as `seedSha256`.
 * A file replaced meanwhile is a new room over other bytes: the editor's parse is then not the room, and is applied over.
 * The seed's writes must all be there, none more and none deleted. Anyone else may have written only the omz map.
 */
export function holdsOnlySeed(doc: Y.Doc, parsed: string | null): boolean {
  const omz = doc.getMap<unknown>("omz");
  const seed = omz.get("seed");
  if (omz.get("kind") !== "xlsx" || typeof seed !== "object" || seed === null) return false;
  if (parsed === null || omz.get("seedSha256") !== parsed) return false;
  const clocks = new Map(Object.entries(seed).map(([client, clock]) => [Number(client), clock as unknown]));
  if (!clocks.size || doc.store.pendingStructs || doc.store.pendingDs) return false;
  for (const client of clocks.keys()) if (!doc.store.clients.has(client)) return false;
  for (const [client, structs] of doc.store.clients) {
    const clock = clocks.get(client);
    const last = structs.at(-1);
    if (clock !== undefined) {
      if (!last || last.id.clock + last.length !== clock || structs.some((one) => one.deleted)) return false;
    } else if (structs.some((one) => one instanceof Y.Item && !one.deleted && one.parent !== omz)) return false;
  }
  return true;
}

/**
 * A session of the library's binding over the frame's doc and awareness; the frame owns both. Read-only
 * is the editor's own `readOnly` (the frame's permission), not the session's advisory `viewer` role.
 *
 * If the room holds only the seed of the bytes `parsed` names, the binding is told so.
 * It then learns the room's keys and applies nothing over the workbook just parsed (app/patches/ooxml-core@2.22.0.patch).
 */
export function openRoom(options: { itemId: string; doc: Y.Doc; awareness: Awareness; parsed?: () => string | null }): CollabSession<XlsxPresence> {
  const session = createCollabSession<XlsxPresence>({
    roomId: roomIdFor(options.itemId),
    provider: roomProvider(options.awareness),
    doc: options.doc,
    user: frameUser(options.awareness),
    sanitizePayload: sanitizeXlsxPresence,
    teardown: false,
  });
  return Object.assign(session, { holdsOnlySeed: () => holdsOnlySeed(options.doc, options.parsed?.() ?? null) });
}

const nothing = () => {};

/** Resolves once the shared doc holds a workbook (at once when it already does); `cancel` stops waiting. */
export function whenFilled(doc: Y.Doc): { ready: Promise<void>; cancel: () => void } {
  let cancel = nothing;
  const ready = new Promise<void>((resolve) => {
    if (!isSharedWorkbookEmpty(doc)) return resolve();
    const check = () => {
      if (isSharedWorkbookEmpty(doc)) return;
      doc.off("afterTransaction", check);
      resolve();
    };
    doc.on("afterTransaction", check);
    cancel = () => doc.off("afterTransaction", check);
  });
  return { ready, cancel };
}

export { isSharedWorkbookEmpty };
