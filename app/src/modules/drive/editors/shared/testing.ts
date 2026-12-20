// A small in-memory stand-in for the server's live Drive rooms, for tests and the local harness. It speaks the Docs
// room protocol as a client sees it (the epoch greeting, sync, presence, the stored count that moves Saved). It keeps
// the `omz` map with the editor elected to fill a room, and serves `live/base` and `live/save` over the Drive mock.
// It makes the server's snapshots after a quiet spell. When the file changed outside the room, it keeps both: a copy
// file, then a new document naming it (sockets close with 1012). The real rooms are server/src/modules/drive/rooms;
// this only stands in.
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";

import type { RoomSocket, SocketHandlers } from "../../../../live/socket";
import type { DriveMock, MockReply } from "../../mock";
import type { DriveItem } from "../../types";
import { OMZ_MAP } from "./room";

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_EPOCH = 101;
const MSG_STORED = 102;
const SERVER = Symbol("server");

const frame = (build: (e: encoding.Encoder) => void): Uint8Array => {
  const e = encoding.createEncoder();
  build(e);
  return encoding.toUint8Array(e);
};
const storedFrame = (n: number) => frame((e) => (encoding.writeVarUint(e, MSG_STORED), encoding.writeVarUint8Array(e, frame((x) => encoding.writeVarUint(x, n)))));
const syncUpdate = (update: Uint8Array) => frame((e) => (encoding.writeVarUint(e, MSG_SYNC), sync.writeUpdate(e, update)));
const awarenessFrame = (awareness: Awareness, clients: number[]) =>
  frame((e) => (encoding.writeVarUint(e, MSG_AWARENESS), encoding.writeVarUint8Array(e, encodeAwarenessUpdate(awareness, clients))));

let epochs = 0;
/** A new uuid-shaped epoch and its 16 bytes. */
function newEpoch(): { id: string; bytes: Uint8Array } {
  epochs += 1;
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[15] = epochs & 0xff;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { id: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`, bytes };
}

interface Conn {
  h: SocketHandlers;
  /** Update messages this socket sent, and how many of them are stored. */
  sent: number;
  stored: number;
  /** Awareness clients this socket spoke for (they leave with it). */
  clients: Set<number>;
  readOnly: boolean;
  /** Greeted: the room's messages go to it (the greeting is always its first frame); until then they wait here. */
  greeted: boolean;
  waiting: Uint8Array[];
}

/** Sends `bytes` to `conn`, or keeps them until its greeting went. */
const post = (conn: Conn, bytes: Uint8Array) => (conn.greeted ? conn.h.message(bytes) : conn.waiting.push(bytes));

/** What a new room is built on: the file's kind, and whether the server fills it itself (Word files, spreadsheets). */
export interface RoomFile {
  kind: string;
  serverFills: boolean;
}

export interface FakeRoom {
  doc: Y.Doc;
  awareness: Awareness;
  conns: Set<Conn>;
  epoch: { id: string; bytes: Uint8Array };
  timer: ReturnType<typeof setTimeout> | null;
  serverFills: boolean;
}

export class FakeRelay {
  readonly rooms = new Map<string, FakeRoom>();
  /** No socket opens (the network is down). */
  offline = false;
  /** Writes are applied and passed on but not stored yet (Saving stays). */
  holdStores = false;
  /** Room ids whose sockets are read-only (the server drops their document updates). */
  readonly readOnly = new Set<string>();
  /** Quiet time before the server writes a changed room into its file. */
  idleMs = 30_000;
  /** The server's snapshot of a room (`drive` wires it to the Drive mock). */
  snapshot: ((roomId: string) => Promise<unknown>) | null = null;

  /** `file(roomId)`: what a new room is built on. */
  constructor(private readonly file: (roomId: string) => RoomFile = () => ({ kind: "pptx", serverFills: false })) {}

  room(roomId: string): FakeRoom {
    let room = this.rooms.get(roomId);
    if (!room) {
      room = this.build(roomId, null);
      this.rooms.set(roomId, room);
    }
    return room;
  }

  private build(roomId: string, kept: { id: string; name: string } | null): FakeRoom {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    // The server holds no presence of its own.
    awareness.setLocalState(null);
    const file = this.file(roomId);
    const room: FakeRoom = { doc, awareness, conns: new Set(), epoch: newEpoch(), timer: null, serverFills: file.serverFills };
    doc.transact(() => {
      const omz = doc.getMap<unknown>(OMZ_MAP);
      omz.set("epoch", room.epoch.id);
      omz.set("kind", file.kind);
      omz.set("snapshot", "server");
      omz.set("etag", null);
      omz.set("dirty", false);
      omz.set("leader", null);
      omz.set("seeded", file.serverFills);
      if (kept) omz.set("kept", kept);
    }, SERVER);
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      for (const conn of room.conns) if (conn !== origin) post(conn, syncUpdate(update));
    });
    doc.on("afterTransaction", (txn: Y.Transaction) => {
      if (txn.origin === SERVER) return;
      const omz = doc.getMap(OMZ_MAP);
      const content = [...txn.changed.keys()].some((type) => {
        let root = type;
        while (root.parent) root = root.parent as typeof type;
        return (root as unknown) !== omz;
      });
      if (!content) return;
      this.write(room, { dirty: true });
      if (room.timer) clearTimeout(room.timer);
      room.timer = setTimeout(() => void this.snapshot?.(roomId), this.idleMs);
    });
    doc.getMap(OMZ_MAP).observe(() => {
      // Filled: nobody needs electing any more.
      if (doc.getMap(OMZ_MAP).get("seeded") === true && doc.getMap(OMZ_MAP).get("leader") !== null) this.write(room, { leader: null });
    });
    awareness.on("change", () => this.elect(room));
    return room;
  }

  private write(room: FakeRoom, values: Record<string, unknown>): void {
    const omz = room.doc.getMap<unknown>(OMZ_MAP);
    room.doc.transact(() => {
      for (const [key, value] of Object.entries(values)) if (omz.get(key) !== value) omz.set(key, value);
    }, SERVER);
  }

  /** The leader of a room to fill: the present editor with the lowest presence id, kept while it stays. */
  private elect(room: FakeRoom): void {
    if (room.serverFills || room.doc.getMap<unknown>(OMZ_MAP).get("seeded") === true) return;
    const editing = new Set<number>();
    for (const conn of room.conns) if (!conn.readOnly) for (const client of conn.clients) editing.add(client);
    const eligible = [...room.awareness.getStates().keys()].filter((client) => editing.has(client));
    const now = room.doc.getMap<unknown>(OMZ_MAP).get("leader");
    const next = typeof now === "number" && eligible.includes(now) ? now : (eligible.toSorted((a, b) => a - b)[0] ?? null);
    if (next !== now) this.write(room, { leader: next });
  }

  /** The SocketFactory: what `setFileSocket` takes. */
  socket = (roomId: string, h: SocketHandlers): RoomSocket => {
    let open = true;
    if (this.offline) {
      queueMicrotask(() => h.closed(1006, "offline"));
      return { send() {}, close() {} };
    }
    const room = this.room(roomId);
    const conn: Conn = { h, sent: 0, stored: 0, clients: new Set(), readOnly: this.readOnly.has(roomId), greeted: false, waiting: [] };
    room.conns.add(conn);
    queueMicrotask(() => {
      if (!open) return;
      h.open();
      h.message(frame((e) => (encoding.writeVarUint(e, MSG_EPOCH), encoding.writeUint8Array(e, room.epoch.bytes))));
      conn.greeted = true;
      h.message(storedFrame(0));
      h.message(frame((e) => (encoding.writeVarUint(e, MSG_SYNC), sync.writeSyncStep1(e, room.doc))));
      const states = [...room.awareness.getStates().keys()];
      if (states.length) h.message(awarenessFrame(room.awareness, states));
      for (const bytes of conn.waiting.splice(0)) if (open) h.message(bytes);
    });
    return {
      send: (bytes) => {
        if (!open) return;
        const d = decoding.createDecoder(bytes);
        const type = decoding.readVarUint(d);
        if (type === MSG_SYNC) {
          const kind = decoding.readVarUint(decoding.clone(d));
          const write = kind !== sync.messageYjsSyncStep1;
          const reply = encoding.createEncoder();
          encoding.writeVarUint(reply, MSG_SYNC);
          if (write && conn.readOnly) decoding.readVarUint(d);
          else sync.readSyncMessage(d, reply, room.doc, conn);
          if (encoding.length(reply) > 1) {
            const answer = encoding.toUint8Array(reply);
            queueMicrotask(() => open && post(conn, answer));
          }
          if (write && !conn.readOnly) {
            conn.sent += 1;
            if (!this.holdStores) this.store(conn);
          }
        } else if (type === MSG_AWARENESS) {
          const update = decoding.readVarUint8Array(d);
          const ud = decoding.createDecoder(update);
          for (let n = decoding.readVarUint(ud); n > 0; n -= 1) {
            conn.clients.add(decoding.readVarUint(ud));
            decoding.readVarUint(ud);
            decoding.readVarString(ud);
          }
          applyAwarenessUpdate(room.awareness, update, conn);
          const out = frame((e) => (encoding.writeVarUint(e, MSG_AWARENESS), encoding.writeVarUint8Array(e, update)));
          for (const other of room.conns) if (other !== conn) post(other, out);
        }
      },
      close: () => {
        if (!open) return;
        open = false;
        this.leave(room, conn);
      },
    };
  };

  private store(conn: Conn): void {
    conn.stored = conn.sent;
    const n = conn.stored;
    queueMicrotask(() => post(conn, storedFrame(n)));
  }

  /** Stores every held write (Saved arrives). */
  release(): void {
    this.holdStores = false;
    for (const room of this.rooms.values()) for (const conn of room.conns) if (conn.stored < conn.sent) this.store(conn);
  }

  private leave(room: FakeRoom, conn: Conn): void {
    room.conns.delete(conn);
    const gone = [...conn.clients].filter((client) => room.awareness.getStates().has(client));
    if (gone.length) {
      for (const client of gone) {
        const meta = room.awareness.meta.get(client);
        if (meta) room.awareness.meta.set(client, { ...meta, clock: meta.clock + 1 });
      }
      removeAwarenessStates(room.awareness, gone, conn);
      const out = awarenessFrame(room.awareness, gone);
      for (const other of room.conns) post(other, out);
    }
    this.elect(room);
  }

  /** The network drops: every socket closes as a dropped connection would. */
  drop(): void {
    for (const room of this.rooms.values()) {
      for (const conn of Array.from(room.conns)) {
        this.leave(room, conn);
        conn.h.closed(1006, "dropped");
      }
    }
  }

  /** The room starts over from the file (a new document, naming the copy its content went to): sockets close with 1012. */
  restart(roomId: string, kept: { id: string; name: string } | null = null): void {
    const old = this.rooms.get(roomId);
    if (!old) return;
    if (old.timer) clearTimeout(old.timer);
    this.rooms.set(roomId, this.build(roomId, kept));
    for (const conn of Array.from(old.conns)) conn.h.closed(1012, "the room started over from the file");
    old.awareness.destroy();
  }

  /** The file changed outside the room (a sync app, an agent, the CLI): the server saves, which keeps both. */
  async changedOutside(roomId: string): Promise<void> {
    const room = this.rooms.get(roomId);
    if (!room) return;
    if (room.doc.getMap<unknown>(OMZ_MAP).get("dirty") === true) await this.snapshot?.(roomId);
    else this.restart(roomId);
  }

  /** A save went into the file (`at`: when; null when the room was only built on the file): clean at the new version. */
  saved(roomId: string, etag: string | null, at: string | null = null): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    if (room.timer) clearTimeout(room.timer);
    this.write(room, at === null ? { etag, dirty: false } : { etag, dirty: false, savedAt: at });
  }

  destroy(): void {
    for (const room of this.rooms.values()) {
      if (room.timer) clearTimeout(room.timer);
      room.awareness.destroy();
    }
  }
}


const LIVE = /^\/api\/v1\/drive\/items\/([^/?]+)\/live\/(base|save)/;

/** What a room is written into its file as; the stand-in editor's text by default. */
export type Exporter = (doc: Y.Doc, seed: Uint8Array) => Uint8Array;
const fakeText: Exporter = (doc) => new TextEncoder().encode(doc.getText("fake").toString());

/**
 * The server side of the rooms over the Drive mock: `live/base` and `live/save`, and the server's own snapshots
 * (a changed room after `relay.idleMs`). A save writes the room with If-Match on the version it was built on. A file
 * that moved on keeps the room's content as a copy named for the person, and the room starts over naming it.
 */
export function serveRooms(mock: DriveMock, relay: FakeRelay, exporter: Exporter = fakeText) {
  const seeds = new Map<string, { bytes: Uint8Array; etag: string | null }>();
  const fetchItem = async (id: string) => mock.handle("GET", `/api/v1/drive/items/${encodeURIComponent(id)}`);

  /** The room's seed: the file as it was when the room was built. */
  async function seedOf(roomId: string, id: string) {
    let seed = seeds.get(roomId);
    const room = relay.room(roomId);
    if (!seed || room.doc.getMap<unknown>(OMZ_MAP).get("etag") === null) {
      const item = (await fetchItem(id)).body as DriveItem;
      const content = await mock.handle("GET", `/api/v1/drive/items/${encodeURIComponent(id)}/content`);
      seed = { bytes: content.bytes ?? new Uint8Array(), etag: item.etag };
      seeds.set(roomId, seed);
      relay.saved(roomId, item.etag);
    }
    return seed;
  }

  async function save(roomId: string): Promise<{ saved: boolean; item: DriveItem | null; copy: DriveItem | null }> {
    const id = roomId.slice("drive:".length);
    const room = relay.rooms.get(roomId);
    const read = await fetchItem(id);
    if (!room || read.status !== 200) return { saved: false, item: null, copy: null };
    const item = read.body as DriveItem;
    const seed = await seedOf(roomId, id);
    const bytes = exporter(room.doc, seed.bytes);
    const base = room.doc.getMap<unknown>(OMZ_MAP).get("etag");
    if (typeof base === "string" && item.etag && base !== item.etag) {
      const copy = await keepCopy(mock, item, bytes);
      seeds.delete(roomId);
      relay.restart(roomId, { id: copy.id, name: copy.name });
      return { saved: false, item: null, copy };
    }
    const form = new FormData();
    form.append("file", new Blob([bytes as Uint8Array<ArrayBuffer>]), item.name);
    const encoded = new Response(form);
    const put = await mock.handle("PUT", `/api/v1/drive/items/${encodeURIComponent(id)}/content`, { "content-type": encoded.headers.get("content-type") ?? "" }, new Uint8Array(await encoded.arrayBuffer()));
    if (put.status !== 200) return { saved: false, item: null, copy: null };
    const saved = put.body as DriveItem;
    relay.saved(roomId, saved.etag, new Date().toISOString());
    return { saved: true, item: saved, copy: null };
  }
  relay.snapshot = save;

  /** Answers `live/base` and `live/save`, or null for any other request. */
  return async function route(method: string, url: string): Promise<MockReply | null> {
    const match = LIVE.exec(url);
    if (!match?.[1]) return null;
    const id = decodeURIComponent(match[1]);
    const read = await fetchItem(id);
    if (read.status !== 200) return read;
    const roomId = `drive:${id}`;
    if (match[2] === "base" && method === "GET") {
      const seed = await seedOf(roomId, id);
      return { status: 200, bytes: seed.bytes, contentType: (read.body as DriveItem).mime_type ?? "application/octet-stream" };
    }
    if (match[2] !== "save" || method !== "POST") return null;
    if (!relay.rooms.get(roomId)?.conns.size) return { status: 409, body: { error: { code: "drive_live_closed", message: "this file is not open in an editor", hint: "Open it, then save." } } };
    return { status: 200, body: await save(roomId) };
  };
}

/** "Report (Ada's copy).docx" beside the file, "Report (Ada's copy 2).docx" when that is taken. */
async function keepCopy(mock: DriveMock, item: DriveItem, bytes: Uint8Array): Promise<DriveItem> {
  const first = mock.me.name.split(/\s+/)[0] || "Someone";
  const dot = item.name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [item.name.slice(0, dot), item.name.slice(dot)] : [item.name, ""];
  const parent = item.parent_id ?? mock.rootOf(mock.personal);
  const taken = new Set([...mock.items.values()].filter((one) => one.parent_id === parent).map((one) => one.name));
  let name = `${stem} (${first}'s copy)${ext}`;
  for (let n = 2; taken.has(name); n += 1) name = `${stem} (${first}'s copy ${n})${ext}`;
  const made = mock.addFile(parent, name, item.mime_type, bytes, { minutes: 0 });
  return (await mock.handle("GET", `/api/v1/drive/items/${encodeURIComponent(made.id)}`)).body as DriveItem;
}
