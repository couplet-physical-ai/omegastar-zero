// An in-memory Omegastar Docs server for tests (never in the app bundle): the REST routes of CONTRACT §7 with
// access levels, the event stream, and page rooms that speak the y-websocket protocol like the real one.

import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import * as sync from "y-protocols/sync";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import { ConnectError, type Method } from "../host/connect";
import { positionBetween } from "./tree";
import type { DocsTransport, RoomSocket, SocketHandlers, StreamHandlers } from "./transport";
import type * as T from "./types";
import { atLeast } from "./types";
import { SCHEMA_VERSION } from "../schema/spec";

const now = () => new Date().toISOString();
let idSeq = 0;
/** Test ids: valid UUIDv7-shaped, increasing. */
export const fakeId = () => `0190a000-0000-7000-8000-${(++idSeq).toString(16).padStart(12, "0")}`;

export const GRACE_ID = "0190a000-0000-7000-8000-0000000000a2";
const ME: T.PersonRef = { id: "0190a000-0000-7000-8000-0000000000a1", email: "ada@example.com", name: "Ada Lovelace", avatar_url: null };

/** What the fake keeps per page (the API's Page is built from it on each read). */
export interface FakeMeta {
  /** Who wrote it (search hits' author); the signed-in person when unset. */
  author?: T.PersonRef;
  /** The last writer: null with `updatedByAgent` for an agent writing for no person (candidate A). */
  updatedBy?: T.PersonRef | null;
  updatedByAgent?: T.AgentRef | null;
  id: string;
  space_key: string;
  parent_id: string | null;
  position: string;
  title: string;
  icon: string | null;
  width: T.Width;
  restricted: boolean;
  my_level: T.Level;
  /** The schema the page was written with (default 1). */
  schema_version?: number;
  /** The person can't see it at all: every route answers 404 (no existence leak) and the tree leaves it out. */
  hidden?: boolean;
  deleted_at: string | null;
  edited_at: string;
  created_at: string;
  verified: T.Page["verified"];
  watching: boolean;
  labels: string[];
  /** Over the read limits: snapshot, restore, copy and template from it answer 409 docs_page_cut. */
  cut?: boolean;
}

export interface FakePage {
  meta: FakeMeta;
  content: unknown;
  doc: Y.Doc;
  /** content_rev: bumped by whole-page writes (PUT …/content). */
  rev?: number;
  /** The document's epoch (CONTRACT §6): new for a new document under the same id (replaceDocument). */
  epoch?: string;
}

/** The fake's URL policy: http(s) on a public-looking host (no IP literals, localhost or *.invalid). */
export function fakeImageAllowed(url: string): boolean {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) && !u.username && !/^(localhost|[\d.]+|\[.*\])$/i.test(u.hostname) && !/\.(invalid|internal|local)$/i.test(u.hostname);
  } catch {
    return false;
  }
}

/** A stand-in signature (the real server's is an HMAC); the QA server checks it before serving the image. */
export function fakeSig(url: string): string {
  let h = 2166136261;
  for (let i = 0; i < url.length; i++) h = Math.imul(h ^ url.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16);
}

/** Like the server: a closed socket's presence goes under clock + 1, so its owner must come back above that. */
function dropPresence(awareness: Awareness, clients: number[], origin: unknown) {
  for (const c of clients) {
    const m = awareness.meta.get(c);
    if (m) awareness.meta.set(c, { ...m, clock: m.clock + 1 });
  }
  removeAwarenessStates(awareness, clients, origin);
}

/** The [client, clock] pairs an awareness update speaks for, or null when one claims someone other than `person`. */
function awarenessOwners(update: Uint8Array, person: string): [number, number][] | null {
  const d = decoding.createDecoder(update);
  const ids: [number, number][] = [];
  for (let n = decoding.readVarUint(d); n > 0; n--) {
    const client = decoding.readVarUint(d);
    const clock = decoding.readVarUint(d);
    const state = JSON.parse(decoding.readVarString(d)) as { user?: { id?: string } } | null;
    if (state && state.user?.id !== person) return null;
    ids.push([client, clock]);
  }
  return ids;
}

const notFound = () => new ConnectError({ status: 404, code: "not_found", message: "Not found", hint: "" });

/** A view/comment peer still gets the page (its step 1 is answered); what it sends is dropped. */
function readOnlySync(d: decoding.Decoder, reply: encoding.Encoder, doc: Y.Doc): number {
  const kind = decoding.readVarUint(d);
  if (kind === sync.messageYjsSyncStep1) sync.readSyncStep1(d, reply, doc);
  return kind;
}
const isWrite = (d: decoding.Decoder) => decoding.readVarUint(decoding.clone(d)) !== sync.messageYjsSyncStep1;
function plainText(n: unknown): string {
  const node = n as { text?: string; content?: unknown[] } | null;
  if (!node) return "";
  if (typeof node.text === "string") return node.text;
  return (node.content ?? []).map(plainText).join(node.content?.every((c) => typeof (c as { text?: unknown }).text === "string") ? "" : "\n\n");
}
const MOVE_WIDENS = "Moving it there would let more people see it";
const moveWidens = (admin: boolean, more: number) =>
  admin
    ? new ConnectError({ status: 409, code: "docs_move_widens", message: MOVE_WIDENS, hint: "Send widen: true to move it anyway.", body: { error: { code: "docs_move_widens", message: MOVE_WIDENS, can_widen: true, more } } })
    : new ConnectError({ status: 403, code: "docs_move_widens", message: MOVE_WIDENS, hint: "Only an admin of the page can.", body: { error: { code: "docs_move_widens", message: MOVE_WIDENS, can_widen: false } } });
const denied = () => new ConnectError({ status: 403, code: "docs_level_required", message: "You can view this but the action needs edit access", hint: "Ask a space admin." });

export type Handler = (m: RegExpMatchArray, body: Record<string, unknown>, q: URLSearchParams) => unknown;

interface FakeRoom {
  awareness: Awareness;
  sockets: Set<SocketHandlers>;
  /** What the store holds (fixtures count as stored) and what was applied but not stored yet, with its sender. */
  stored: Y.Doc;
  /** Applied writes waiting for the store, each with its sender and that socket's message number. */
  queue: { update: Uint8Array; from: SocketHandlers; msg: number }[];
}

/** One socket's update messages (step 2s and updates) as the server numbers them (API.md §9 type 102). */
interface Counted {
  sent: number;
  /** The first `stored` are stored (what type 102 says). */
  stored: number;
  done: Set<number>;
}

const frame = (build: (e: encoding.Encoder) => void) => {
  const e = encoding.createEncoder();
  build(e);
  return encoding.toUint8Array(e);
};
const equalBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const uuidBytes = (u: string) => Uint8Array.from(u.replace(/-/g, "").match(/../g)!.map((h) => parseInt(h, 16)));
const ackFrame = (stored: Y.Doc) => frame((e) => (encoding.writeVarUint(e, 100), encoding.writeVarUint8Array(e, Y.encodeStateVector(stored))));
const fullFrame = (f: { bytes: number; limit: number }) =>
  frame((e) => (encoding.writeVarUint(e, 103), encoding.writeVarUint8Array(e, frame((b) => (encoding.writeVarUint(b, f.bytes), encoding.writeVarUint(b, f.limit))))));
const countFrame = (n: number) => frame((e) => (encoding.writeVarUint(e, 102), encoding.writeVarUint8Array(e, frame((b) => encoding.writeVarUint(b, n)))));

export class FakeDocsServer implements DocsTransport {
  kind = "fake" as const;
  me = ME;
  /** A server under load: this many writes from sockets (step 2s, updates) are dropped without a word. */
  dropWrites = 0;
  /** /me `limits.max_depth` and the depth checks of create and move; null: an older server without limits. */
  maxDepth: number | null = 100;
  /** Spaces whose readers include people outside the others' (a page moved in would be seen by more people). */
  widerSpaces = new Set<string>();
  /** The `more` a page admin is told for a widening move. */
  moreReaders = 12;
  /** /me says the limit (false: the server checks it but the client isn't told, so only the 422 answers). */
  reportLimits = true;
  /** Acknowledgements (API.md §9 `?ack=1`): the count greeting (102, N = 0) before the room's step 1, then a count
   *  of this socket's stored messages after each store that covers more; the stored vector (100) after the step 1
   *  and after each store that advanced it. False: an older server that sends none. */
  acks = true;
  /** Each socket's numbered update messages. */
  private counted = new Map<SocketHandlers, Counted>();
  /** A stored vector's ack (100) goes to every socket of the room; false: only to its senders still connected. */
  roomWideAcks = true;
  /** Stores wait for flushStores() (a slow store); otherwise each write is stored at once (a microtask later). */
  holdStores = false;
  /** False: GET /pages/{id} leaves out `labels`, as v0.2.5 and v0.3.0 servers do. */
  pageLabels = true;
  spaces = new Map<string, T.DocSpace>();
  pages = new Map<string, FakePage>();
  comments: T.Comment[] = [];
  stars = new Set<string>();
  visits: { id: string; at: string }[] = [];
  notifications: T.DocNotification[] = [];
  templates: T.Template[] = [];
  /** Every request made, "GET /spaces" style. */
  calls: string[] = [];
  /** Requests whose path matches fail with this (then the rule is removed). */
  failNext: { match: RegExp; error: ConnectError } | null = null;
  /** GET /api/v1/people/{id} (besides `me`): who a mention's id names. */
  people = new Map<string, T.PersonById>([[GRACE_ID, { id: GRACE_ID, email: "grace@example.com", name: "Grace Hopper", active: true }]]);
  /** The next matching write is stored, then answered 500 docs_write_unaudited (its audit row failed: API.md §15). */
  unauditedNext: RegExp | null = null;
  /** Slow every answer down (ms). */
  latency = 0;
  /** /me makes and names your personal space, as the server does for a person; false: an agent's /me (none). */
  personalOnMe = true;
  private streams = new Set<StreamHandlers>();
  private rooms = new Map<string, FakeRoom>();
  private routes: [Method, RegExp, Handler][] = [];

  constructor() {
    this.route();
  }

  // Fixtures

  addSpace(key: string, name: string, level: T.Level | null = "admin"): T.DocSpace {
    const s: T.DocSpace = { id: fakeId(), key, name, description: "", icon: null, kind: key.startsWith("~") ? "personal" : "team", home_page_id: null, archived_at: null, created_at: now(), updated_at: now(), my_level: level, partial: level === null, page_count: 0, starred: false, watching: false, owner: null, created_by: this.me };
    this.spaces.set(key, s);
    return s;
  }

  addPage(space: string, title: string, parent: string | null = null, extra: Partial<FakeMeta> = {}): FakeMeta {
    const s = this.spaces.get(space);
    if (!s) throw new Error(`no space ${space}`);
    const sibs = [...this.pages.values()].filter((p) => p.meta.space_key === space && p.meta.parent_id === parent && !p.meta.deleted_at).map((p) => p.meta.position).toSorted();
    const meta: FakeMeta = {
      id: fakeId(), space_key: space, parent_id: parent, position: positionBetween(sibs.at(-1) ?? null, null), title, icon: null, width: "narrow", restricted: false,
      my_level: s.my_level ?? "view", deleted_at: null, edited_at: now(), created_at: now(), verified: null, watching: false, labels: [], ...extra,
    };
    this.pages.set(meta.id, { meta, content: { type: "doc", content: [{ type: "paragraph", attrs: { blockId: `b${meta.id.slice(-6)}` } }] }, doc: new Y.Doc() });
    s.page_count++;
    return meta;
  }

  /** Your personal space's key, as the server derives it from your email (`~ada`). */
  get personalKey(): string {
    return `~${this.me.email.split("@")[0]!.toLowerCase()}`;
  }

  /** Your personal space, made on first use (GET /me does it, like the server); `make` builds a new one. */
  ownSpace(make: (key: string, name: string) => T.DocSpace = (k, n) => this.addSpace(k, n)): T.DocSpace {
    const have = this.spaces.get(this.personalKey);
    if (have) return have;
    const sp = make(this.personalKey, this.me.name);
    sp.owner = this.me;
    return sp;
  }

  /** /me's personal_space and default_space_key: yours (made now) for a person, else none and the first space. */
  personalOfMe(make?: (key: string, name: string) => T.DocSpace): Pick<T.Me, "personal_space" | "default_space_key"> {
    if (!this.personalOnMe) return { personal_space: null, default_space_key: [...this.spaces.keys()][0] ?? null };
    const own = this.ownSpace(make);
    return { personal_space: { id: own.id, key: own.key, name: own.name, icon: own.icon }, default_space_key: own.key };
  }

  /** The spaces a list shows you: never another person's personal space, a super admin's list included. */
  listedSpaces(): T.DocSpace[] {
    return [...this.spaces.values()].filter((s) => s.kind !== "personal" || s.key === this.personalKey);
  }

  /** A space with `count` pages in a few levels (the 10,000-page budget). */
  bulk(space: string, count: number, fanout = 20): void {
    let parents: (string | null)[] = [null];
    let made = 0;
    while (made < count) {
      const next: string[] = [];
      for (const p of parents) {
        for (let i = 0; i < fanout && made < count; i++, made++) next.push(this.addPage(space, `Page ${made + 1}`, p).id);
        if (made >= count) break;
      }
      parents = next;
    }
  }

  /** One `docs` event to every open stream (API.md §3). */
  emit(type: string, e: Record<string, unknown>) {
    for (const h of this.streams) h.event("docs", JSON.stringify({ type, ...e }), null);
  }

  // Transport

  async request<R>(method: Method, path: string, body?: unknown): Promise<R> {
    this.calls.push(`${method} ${path}`);
    if (this.latency) await new Promise((r) => setTimeout(r, this.latency));
    if (this.failNext && this.failNext.match.test(`${method} ${path}`)) {
      const e = this.failNext.error;
      this.failNext = null;
      throw e;
    }
    const [p, query] = path.split("?");
    for (const [m, re, h] of this.routes) {
      const hit = m === method ? p!.match(re) : null;
      if (!hit) continue;
      const out = structuredClone(h(hit, (body ?? {}) as Record<string, unknown>, new URLSearchParams(query ?? ""))) as R;
      if (!this.unauditedNext?.test(`${method} ${path}`)) return out;
      this.unauditedNext = null;
      throw new ConnectError({ status: 500, code: "docs_write_unaudited", message: "Saved, but its audit entry wasn't", hint: "", body: { error: { code: "docs_write_unaudited", stored: true } } });
    }
    throw notFound();
  }

  async upload(page: string, bytes: Uint8Array, meta: { name: string; type: string }): Promise<T.Attachment> {
    this.calls.push(`UPLOAD ${page} ${meta.name} ${bytes.length}`);
    this.live(page);
    const id = fakeId();
    return { id, page_id: page, blob_id: fakeId(), filename: meta.name, mime: meta.type, size: bytes.length, created_by: this.me, created_at: now(), url: `/api/v1/docs/attachments/${id}/content` };
  }

  stream = (h: StreamHandlers) => {
    this.streams.add(h);
    queueMicrotask(() => {
      if (!this.streams.has(h)) return;
      h.open();
      h.event("ready", "{}", null);
    });
    return () => void this.streams.delete(h);
  };

  /** Close every event stream as a network drop would. */
  dropStreams() {
    for (const h of Array.from(this.streams)) {
      this.streams.delete(h);
      h.closed(1006, "dropped");
    }
  }

  socket = (pageId: string, h: SocketHandlers): RoomSocket => {
    const page = this.pages.get(pageId);
    let open = true;
    if (!page || page.meta.deleted_at) {
      queueMicrotask(() => h.closed(4404, "gone"));
      return { send() {}, close() {} };
    }
    const room = this.room(pageId, page.doc);
    const readOnly = page.meta.my_level === "view" || page.meta.my_level === "comment";
    // Like the server (CONTRACT §6): presence only under the socket's own person id; it goes when the socket does.
    const announced = new Set<number>();
    room.sockets.add(h);
    queueMicrotask(() => {
      if (!open) return;
      h.open();
      // ?ack=1 sockets: the document's epoch first (type 101, 16 raw bytes), before anything else.
      if (this.acks && page.epoch) h.message(frame((e) => (encoding.writeVarUint(e, 101), encoding.writeUint8Array(e, uuidBytes(page.epoch!)))));
      if (this.acks) h.message(countFrame(0));
      const full = this.full.get(pageId);
      if (this.acks && full) h.message(fullFrame(full));
      h.message(frame((e) => (encoding.writeVarUint(e, 0), sync.writeSyncStep1(e, page.doc))));
      if (this.acks) h.message(ackFrame(room.stored));
      const states = [...room.awareness.getStates().keys()];
      if (states.length) h.message(frame((e) => (encoding.writeVarUint(e, 1), encoding.writeVarUint8Array(e, encodeAwarenessUpdate(room.awareness, states)))));
    });
    return {
      send: (bytes) => {
        if (!open) return;
        const d = decoding.createDecoder(bytes);
        const type = decoding.readVarUint(d);
        if (type === 0) {
          const reply = encoding.createEncoder();
          encoding.writeVarUint(reply, 0);
          const before = Y.encodeStateVector(page.doc);
          const write = isWrite(d);
          // Every update message is numbered, a dropped one too: it is never stored, so the count never passes it.
          const msg = write ? this.countOf(h).sent + 1 : 0;
          if (write) this.countOf(h).sent = msg;
          const dropped = !readOnly && this.dropWrites > 0 && write;
          if (dropped) this.dropWrites--;
          if (readOnly || dropped) readOnlySync(d, reply, page.doc);
          else sync.readSyncMessage(d, reply, page.doc, h);
          if (encoding.length(reply) > 1) queueMicrotask(() => open && h.message(encoding.toUint8Array(reply)));
          // A read-only socket's update is refused (the server closes such a socket with 4409): never stored or acked.
          if (write && !dropped && !readOnly) this.broadcast(room, h, page.doc, before, msg);
        } else if (type === 1) {
          const u = decoding.readVarUint8Array(d);
          const ids = awarenessOwners(u, this.me.id);
          if (!ids) return;
          ids.forEach(([c]) => announced.add(c));
          // A clock the room already has (or passed) is ignored, and not passed on.
          if (!ids.some(([c, clock]) => (room.awareness.meta.get(c)?.clock ?? -1) < clock)) return;
          applyAwarenessUpdate(room.awareness, u, h);
          for (const o of room.sockets) if (o !== h) o.message(frame((e) => (encoding.writeVarUint(e, 1), encoding.writeVarUint8Array(e, u))));
        }
      },
      close: () => {
        open = false;
        room.sockets.delete(h);
        this.counted.delete(h);
        dropPresence(room.awareness, [...announced], h);
      },
    };
  };

  /** A new document under the same page id (what an epoch guards against): new Y.Doc, new epoch, open rooms shut. */
  replaceDocument(pageId: string, text: string, epoch: string) {
    const p = this.pages.get(pageId)!;
    for (const h of Array.from(this.rooms.get(pageId)?.sockets ?? [])) h.closed(1012, "restart");
    this.rooms.delete(pageId);
    p.doc = new Y.Doc();
    const para = new Y.XmlElement("paragraph");
    para.insert(0, [new Y.XmlText(text)]);
    p.doc.getXmlFragment("default").push([para]);
    p.epoch = epoch;
  }

  private room(pageId: string, doc: Y.Doc) {
    let r = this.rooms.get(pageId);
    if (!r) {
      const stored = new Y.Doc();
      Y.applyUpdate(stored, Y.encodeStateAsUpdate(doc));
      this.rooms.set(pageId, (r = { awareness: new Awareness(doc), sockets: new Set(), stored, queue: [] }));
    }
    return r;
  }

  private countOf(h: SocketHandlers): Counted {
    let c = this.counted.get(h);
    if (!c) this.counted.set(h, (c = { sent: 0, stored: 0, done: new Set() }));
    return c;
  }

  /** Applied, broadcast at once (when it changed something), then queued for the store in order: a write that
   *  changed nothing is stored once everything before it is. */
  private broadcast(room: FakeRoom, from: SocketHandlers, doc: Y.Doc, before: Uint8Array, n: number) {
    const update = Y.encodeStateAsUpdate(doc, before);
    if (update.length > 2) {
      const msg = frame((e) => (encoding.writeVarUint(e, 0), sync.writeUpdate(e, update)));
      for (const o of room.sockets) if (o !== from) o.message(msg);
    }
    room.queue.push({ update, from, msg: n });
    if (!this.holdStores) queueMicrotask(() => this.store(room));
  }

  /** Store the queued writes of `pageId` (every page without one; the first `n` only with one); the room hears
   *  the ack when the stored vector advanced. */
  flushStores(pageId?: string, n?: number) {
    for (const [id, room] of this.rooms) if (!pageId || id === pageId) this.store(room, n);
  }

  private store(room: FakeRoom, n = room.queue.length) {
    const batch = room.queue.splice(0, n);
    if (!batch.length) return;
    const before = Y.encodeStateVector(room.stored);
    for (const q of batch) Y.applyUpdate(room.stored, q.update);
    for (const q of batch) this.countOf(q.from).done.add(q.msg);
    if (!this.acks) return;
    // Each sender hears how many of its messages are stored, in order: a dropped one holds the count below it.
    for (const h of new Set(batch.map((q) => q.from))) {
      const c = this.countOf(h);
      const was = c.stored;
      while (c.done.has(c.stored + 1)) c.stored++;
      if (c.stored > was && room.sockets.has(h)) h.message(countFrame(c.stored));
    }
    if (equalBytes(before, Y.encodeStateVector(room.stored))) return;
    const ack = ackFrame(room.stored);
    const to = this.roomWideAcks ? [...room.sockets] : [...new Set(batch.map((q) => q.from))].filter((h) => room.sockets.has(h));
    for (const h of to) h.message(ack);
  }

  /** Writes applied in the page's room and not stored yet. */
  queued(pageId: string): number {
    return this.rooms.get(pageId)?.queue.length ?? 0;
  }

  /** The room's stored state vector (what an ack would carry). */
  storedVector(pageId: string): Uint8Array | null {
    const room = this.rooms.get(pageId);
    return room ? Y.encodeStateVector(room.stored) : null;
  }

  /** Close a page's sockets with `code` (4403: access removed, 1006: a drop); their presence goes with them. */
  /** Pages past 75 % of the page limit (type 103 in the greeting); sayFull also tells the open sockets now. */
  full = new Map<string, { bytes: number; limit: number }>();
  sayFull(pageId: string, bytes: number, limit: number) {
    this.full.set(pageId, { bytes, limit });
    for (const h of this.rooms.get(pageId)?.sockets ?? []) h.message(fullFrame({ bytes, limit }));
  }

  kick(pageId: string, code: number, reason = "kicked") {
    const room = this.rooms.get(pageId);
    for (const h of Array.from(room?.sockets ?? [])) {
      room!.sockets.delete(h);
      h.closed(code, reason);
    }
    const others = [...(room?.awareness.getStates().keys() ?? [])].filter((c) => c !== room!.awareness.clientID);
    if (room && others.length) dropPresence(room.awareness, others, "kick");
  }

  /** The server restarts the page's room from its store: writes applied but not stored yet are gone. */
  restartRoom(pageId: string) {
    const room = this.rooms.get(pageId);
    const page = this.pages.get(pageId);
    if (!room || !page) return;
    for (const h of Array.from(room.sockets)) {
      room.sockets.delete(h);
      h.closed(1012, "restart");
    }
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(room.stored));
    page.doc = doc;
    this.rooms.delete(pageId);
  }

  docOf(pageId: string): Y.Doc | undefined {
    return this.pages.get(pageId)?.doc;
  }

  // Routes

  private live(id: string): FakePage {
    const p = this.pages.get(id);
    if (!p || p.meta.deleted_at || p.meta.hidden) throw notFound();
    return p;
  }

  space(key: string): T.DocSpace {
    const s = this.spaces.get(key);
    if (!s) throw notFound();
    return s;
  }

  spaceRef(key: string): T.SpaceRef {
    const s = this.space(key);
    return { id: s.id, key: s.key, name: s.name, icon: s.icon };
  }

  private kids(id: string) {
    return [...this.pages.values()].filter((p) => p.meta.parent_id === id && !p.meta.deleted_at).length;
  }

  summary(m: FakeMeta): T.PageSummary {
    return {
      id: m.id, space_id: this.space(m.space_key).id, space_key: m.space_key, parent_id: m.parent_id, position: m.position,
      title: m.title, icon: m.icon, status: "current", restricted: m.restricted, child_count: this.kids(m.id), edited_at: m.edited_at, updated_by: m.updatedBy === undefined ? this.me : m.updatedBy, updated_by_agent: m.updatedByAgent ?? null,
    };
  }

  page(id: string): T.Page {
    const p = this.live(id);
    const m = p.meta;
    const ancestors: T.PageRef[] = [];
    for (let up = m.parent_id; up; up = this.pages.get(up)?.meta.parent_id ?? null) {
      const x = this.pages.get(up)!.meta;
      ancestors.unshift({ id: x.id, title: x.title, icon: x.icon, space_key: x.space_key });
    }
    return {
      ...this.summary(m), space: this.spaceRef(m.space_key), ancestors, cover: null, width: m.width, verified: m.verified, owner: this.me, created_by: this.me,
      created_at: m.created_at, updated_at: m.edited_at, content_rev: p.rev ?? 1, version: 0, ...(this.pageLabels ? { labels: m.labels } : {}), reactions: [], outline: [], inherited_restriction: null,
      deleted_at: m.deleted_at, imported_from: null, my_level: m.my_level, starred: this.stars.has(id), watching: m.watching, view_count: 0, viewer_count: 0,
      ...(m.cut ? { cut: true } : {}), ...(p.epoch ? { doc_epoch: p.epoch } : {}), format: "json", content: p.content, schema_version: p.meta.schema_version ?? 1, created_by_agent: null, images: {}, damaged_elements: 0,
    };
  }

  /** The signed proxy path for an external image (API.md §unfurl), or null where the URL policy refuses it. */
  sign(url: string): string | null {
    if (!fakeImageAllowed(url)) return null;
    return `/api/v1/docs/unfurl/image?u=${encodeURIComponent(url)}&sig=${fakeSig(url)}`;
  }

  private preview(url: string): T.LinkPreview | null {
    if (!fakeImageAllowed(url)) return null;
    const u = new URL(url);
    return {
      url, canonical_url: url, provider: "web", provider_label: u.hostname, kind: "link", title: `${u.hostname}${u.pathname === "/" ? "" : u.pathname}`,
      subtitle: null, summary: "A page on the web, previewed through the server.", image: this.sign(`${u.origin}/og.png`), favicon_url: this.sign(`${u.origin}/favicon.ico`),
      image_width: 1200, image_height: 630, site_name: u.hostname, fetched_at: now(), restricted: false, page: null,
    };
  }

  private node(m: FakeMeta, kids = this.kids(m.id)): T.TreeNode {
    return { id: m.id, parent_id: m.parent_id, position: m.position, title: m.title, icon: m.icon, child_count: kids, restricted: m.restricted, detached: false, status: "current" };
  }

  /** A space's live pages as tree nodes, counting children in one pass (10,000-page trees stay linear). */
  private nodes(key: string): T.TreeNode[] {
    const metas = [...this.pages.values()].map((p) => p.meta).filter((m) => m.space_key === key && !m.deleted_at && !m.hidden);
    const kids = new Map<string, number>();
    for (const m of metas) if (m.parent_id) kids.set(m.parent_id, (kids.get(m.parent_id) ?? 0) + 1);
    return metas.map((m) => this.node(m, kids.get(m.id) ?? 0));
  }

  private canEdit(m: FakeMeta) {
    if (m.my_level !== "edit" && m.my_level !== "admin") throw denied();
  }

  /** The nearest restricted page at or above `id`. */
  private guard(id: string | null): string | null {
    for (let cur = id; cur; cur = this.pages.get(cur)?.meta.parent_id ?? null) if (this.pages.get(cur)?.meta.restricted) return cur;
    return null;
  }

  /** Moving from under `from` to under `to` (one space) may show a page to more people: it leaves what restricts it. */
  private widensWithin(from: string | null, to: string | null): boolean {
    const fromGuard = this.guard(from);
    if (!fromGuard) return false;
    const then = this.guard(to);
    return !then || !this.subtree(fromGuard).includes(then);
  }

  /** /me's `limits` (every fake /me route spreads it in). */
  meLimits(): { limits?: T.DocsLimits } {
    return this.maxDepth && this.reportLimits ? { limits: { max_depth: this.maxDepth } } : {};
  }

  /** 422 docs_tree_too_deep when `height` levels under `parent` would pass maxDepth (the top level is depth 1). */
  checkDepth(parent: string | null, height: number) {
    let d = 0;
    for (let cur = parent; cur; d++) cur = this.pages.get(cur)?.meta.parent_id ?? null;
    if (this.maxDepth && d + height > this.maxDepth)
      throw new ConnectError({ status: 422, code: "docs_tree_too_deep", message: `Pages can't be nested more than ${this.maxDepth} deep`, hint: "" });
  }

  height(id: string): number {
    const kids = [...this.pages.values()].filter((p) => p.meta.parent_id === id && !p.meta.deleted_at);
    return 1 + Math.max(0, ...kids.map((k) => this.height(k.meta.id)));
  }

  private subtree(id: string): string[] {
    const out = [id];
    for (let i = 0; i < out.length; i++) for (const p of this.pages.values()) if (p.meta.parent_id === out[i]) out.push(p.meta.id);
    return out;
  }

  private place(m: FakeMeta, parent: string | null, b: Record<string, unknown>) {
    const sibs = [...this.pages.values()].map((p) => p.meta).filter((x) => x.space_key === m.space_key && x.parent_id === parent && x.id !== m.id && !x.deleted_at).toSorted((x, y) => (x.position < y.position ? -1 : 1));
    let i = sibs.length - 1;
    if (typeof b.after_id === "string") i = sibs.findIndex((s) => s.id === b.after_id);
    else if (typeof b.before_id === "string") i = sibs.findIndex((s) => s.id === b.before_id) - 1;
    m.parent_id = parent;
    m.position = positionBetween(sibs[i]?.position ?? null, sibs[i + 1]?.position ?? null);
  }

  private list<X>(items: X[]): T.ListOut<X> {
    return { items, next_cursor: null };
  }

  /** Add or override a route (tests and area fakes: `installXRoutes(server)`); checked before the built-in ones. */
  on(method: Method, re: RegExp, h: Handler) {
    this.routes.unshift([method, re, h]);
  }

  /** The stored page (meta, content, Y.Doc) for area fakes. */
  stored(id: string) {
    return this.live(id);
  }

  private route() {
    const r = (m: Method, re: RegExp, h: Handler) => this.routes.push([m, re, h]);
    const id = "([0-9a-f-]{36})";
    const key = "([A-Z][A-Z0-9]{1,15}|~[a-z0-9._-]+)";
    // A whole-page write names the content_rev it read (API.md §content): stale → 409, missing on content → 400.
    r("PUT", new RegExp(`^/pages/${id}/content$`), (m, b) => {
      const p = this.live(m[1]!);
      if (!atLeast(p.meta.my_level, "edit")) throw denied();
      const rev = p.rev ?? 1;
      if (b.overwrite !== true && typeof b.base_rev !== "number") throw new ConnectError({ status: 400, code: "docs_base_rev_required", message: "base_rev is required on a page with content", hint: "Read the page first." });
      if (b.overwrite !== true && b.base_rev !== rev) throw new ConnectError({ status: 409, code: "docs_stale_rev", message: `The page moved on (content_rev ${rev})`, hint: "Read it again." });
      p.rev = rev + 1;
      p.meta.edited_at = now();
      if (b.format === undefined || b.format === "json") p.content = b.content;
      return { content_rev: p.rev, version: null, changed_blocks: 1 };
    });
    r("GET", new RegExp(`^/pages/${id}/descendants$`), (m, _b, q) => {
      this.live(m[1]!);
      const depth = Math.min(5, Math.max(1, Number(q.get("depth") ?? 1)));
      const kids = (pid: string, d: number): T.Descendant[] =>
        [...this.pages.values()].filter((x) => x.meta.parent_id === pid && !x.meta.deleted_at).toSorted((a, b) => (a.meta.position < b.meta.position ? -1 : 1)).map((x) => ({ id: x.meta.id, title: x.meta.title, icon: x.meta.icon, ...(d > 1 ? { children: kids(x.meta.id, d - 1) } : {}) }));
      return { items: kids(m[1]!, depth), truncated: false };
    });
    r("GET", /^\/me$/, () => ({
      person: { ...this.me, department: "Software", team: null, title: null }, agent: null, schema_version: SCHEMA_VERSION, principals: ["everyone", `person:${this.me.email}`], super_admin: false,
      ...this.personalOfMe(), counts: { unread_notifications: this.notifications.filter((x) => !x.read_at).length, starred: this.stars.size, spaces: this.listedSpaces().length },
      ...this.meLimits(),
    }));
    r("GET", /^\/spaces$/, () => this.list(this.listedSpaces()));
    r("POST", /^\/spaces$/, (_m, b) => {
      if (b.kind === "personal") return this.ownSpace();
      if (this.spaces.has(String(b.key))) throw new ConnectError({ status: 400, code: "docs_space_key_taken", message: "Another space uses this key", hint: "", fields: { key: "Another space uses this key" } });
      const s = this.addSpace(String(b.key), String(b.name));
      const home = this.addPage(s.key, "Overview");
      s.home_page_id = home.id;
      this.emit("space", { space_id: s.id, space_key: s.key, op: "created" });
      return s;
    });
    r("GET", new RegExp(`^/spaces/${key}$`), (m) => this.space(decodeURIComponent(m[1]!)));
    r("PUT", new RegExp(`^/spaces/${key}/star$`), (m) => ({ starred: (this.space(m[1]!).starred = true) }));
    r("DELETE", new RegExp(`^/spaces/${key}/star$`), (m) => ({ starred: (this.space(m[1]!).starred = false) }));
    r("GET", new RegExp(`^/spaces/${key}/tree$`), (m) => {
      const s = this.space(m[1]!);
      return { space: { ...this.spaceRef(m[1]!), home_page_id: s.home_page_id, my_level: s.my_level }, tree_rev: 1, items: this.nodes(m[1]!), next_cursor: null, truncated: false };
    });
    r("GET", new RegExp(`^/spaces/${key}/access$`), (m) => ({ grants: [{ principal: "everyone", kind: "everyone", label: "Everyone", level: "view" }], my_level: this.space(m[1]!).my_level, can_manage: this.space(m[1]!).my_level === "admin" }));
    r("POST", /^\/pages$/, (_m, b) => {
      const s = this.space(String(b.space_key));
      if (s.my_level !== "edit" && s.my_level !== "admin") throw denied();
      this.checkDepth((b.parent_id as string | null) ?? null, 1);
      const meta = this.addPage(s.key, String(b.title ?? ""), (b.parent_id as string | null) ?? null);
      if (typeof b.id === "string") {
        const p = this.pages.get(meta.id)!;
        this.pages.delete(meta.id);
        meta.id = b.id;
        this.pages.set(b.id, p);
      }
      this.place(meta, meta.parent_id, b);
      this.emit("tree", { space_id: s.id, space_key: s.key, page_id: meta.id, op: "created", tree_rev: 2 });
      return this.page(meta.id);
    });
    r("GET", new RegExp(`^/pages/${id}$`), (m, _b, q) => {
      const p = this.page(m[1]!);
      if (q.get("visit") !== "false") this.visits = [{ id: m[1]!, at: now() }, ...this.visits.filter((v) => v.id !== m[1])];
      // format=none drops the body; markdown/text are strings on the server (the fake gives the page's plain text).
      const format = q.get("format");
      if (format === "none") return { ...p, format: "none", content: null };
      if (format === "markdown" || format === "text") return { ...p, format, content: plainText(p.content) };
      return p;
    });
    r("PATCH", new RegExp(`^/pages/${id}$`), (m, b) => {
      const p = this.live(m[1]!);
      this.canEdit(p.meta);
      if (typeof b.title === "string") p.meta.title = b.title;
      if (b.width) p.meta.width = b.width as T.Width;
      if (typeof b.icon === "string") p.meta.icon = b.icon || null;
      if (b.verified !== undefined) p.meta.verified = b.verified ? { at: now(), by: this.me } : null;
      p.meta.edited_at = now();
      const s = this.space(p.meta.space_key);
      this.emit("page", { page_id: p.meta.id, space_id: s.id, op: "meta" });
      // The real server also tells tree readers about title and icon changes.
      if (typeof b.title === "string" || typeof b.icon === "string") this.emit("tree", { space_id: s.id, space_key: s.key, page_id: p.meta.id, op: typeof b.title === "string" ? "renamed" : "icon", tree_rev: 2 });
      return { ...this.page(m[1]!), format: "none", content: null };
    });
    r("POST", new RegExp(`^/pages/${id}/move$`), (m, b) => {
      const p = this.live(m[1]!);
      this.canEdit(p.meta);
      const parent = (b.parent_id as string | null) ?? null;
      if (parent && this.subtree(m[1]!).includes(parent)) throw new ConnectError({ status: 409, code: "docs_move_cycle", message: "A page can't move into itself", hint: "" });
      this.checkDepth(parent, this.height(m[1]!));
      const across = typeof b.space_key === "string" && b.space_key !== p.meta.space_key;
      // Never widened unless a page admin says so (widen: true); else 403 (editor) / 409 with the count (admin).
      const widens = !p.meta.restricted && ((across && this.widerSpaces.has(b.space_key as string)) || this.widensWithin(p.meta.parent_id, parent));
      const admin = p.meta.my_level === "admin";
      if (b.dry_run === true) return { widens, can_widen: !widens || admin, ...(widens && admin ? { more: this.moreReaders } : {}) };
      if (widens && (!admin || b.widen !== true)) throw moveWidens(admin, this.moreReaders);
      if (across) for (const sid of this.subtree(m[1]!)) this.pages.get(sid)!.meta.space_key = b.space_key as string;
      this.place(p.meta, parent, b);
      this.emit("tree", { space_id: this.space(p.meta.space_key).id, space_key: p.meta.space_key, page_id: p.meta.id, op: "moved", tree_rev: 3 });
      return widens ? { ...this.summary(p.meta), widens: true } : this.summary(p.meta);
    });
    r("DELETE", new RegExp(`^/pages/${id}$`), (m) => {
      const p = this.live(m[1]!);
      this.canEdit(p.meta);
      const ids = this.subtree(m[1]!);
      for (const sid of ids) this.pages.get(sid)!.meta.deleted_at = now();
      this.kick(m[1]!, 4404);
      this.emit("tree", { space_id: this.space(p.meta.space_key).id, space_key: p.meta.space_key, page_id: p.meta.id, op: "trashed", tree_rev: 4 });
      return { id: m[1], deleted_at: p.meta.deleted_at, trashed: ids.length };
    });
    r("POST", new RegExp(`^/pages/${id}/restore$`), (m) => {
      const p = this.pages.get(m[1]!);
      if (!p) throw notFound();
      if (!p.meta.deleted_at) throw new ConnectError({ status: 409, code: "docs_not_trashed", message: "It isn't in the trash", hint: "" });
      for (const sid of this.subtree(m[1]!)) this.pages.get(sid)!.meta.deleted_at = null;
      this.emit("tree", { space_id: this.space(p.meta.space_key).id, space_key: p.meta.space_key, page_id: p.meta.id, op: "restored", tree_rev: 5 });
      return this.summary(p.meta);
    });
    r("DELETE", new RegExp(`^/pages/${id}/forever$`), (m) => {
      for (const sid of this.subtree(m[1]!)) this.pages.delete(sid);
      return {};
    });
    r("GET", /^\/trash$/, (_m, _b, q) =>
      this.list([...this.pages.values()].map((p) => p.meta).filter((x) => x.deleted_at && (!x.parent_id || !this.pages.get(x.parent_id)?.meta.deleted_at) && (!q.get("space") || x.space_key === q.get("space"))).map((x) => ({ ...this.summary(x), deleted_at: x.deleted_at!, deleted_by: this.me, descendants: this.subtree(x.id).length - 1 }))),
    );
    r("GET", new RegExp(`^/pages/${id}/ancestors$`), (m) => ({ items: this.page(m[1]!).ancestors }));
    r("GET", new RegExp(`^/pages/${id}/children$`), (m) => this.list([...this.pages.values()].map((p) => p.meta).filter((x) => x.parent_id === m[1] && !x.deleted_at).toSorted((x, y) => (x.position < y.position ? -1 : 1)).map((x) => this.summary(x))));
    r("PUT", new RegExp(`^/pages/${id}/star$`), (m) => (this.live(m[1]!), this.stars.add(m[1]!), { starred: true }));
    r("DELETE", new RegExp(`^/pages/${id}/star$`), (m) => (this.stars.delete(m[1]!), { starred: false }));
    r("PUT", new RegExp(`^/pages/${id}/watch$`), (m) => ({ watching: (this.live(m[1]!).meta.watching = true) }));
    r("DELETE", new RegExp(`^/pages/${id}/watch$`), (m) => ({ watching: (this.live(m[1]!).meta.watching = false) }));
    r("GET", /^\/starred$/, () =>
      this.list([...this.stars].map((s) => this.pages.get(s)).filter((p): p is FakePage => !!p && !p.meta.deleted_at).map((p) => ({ kind: "page", page: this.summary(p.meta), space: null, starred_at: now() }))),
    );
    r("POST", /^\/unfurl\/sign$/, (_m, b) => ({ urls: Object.fromEntries(((b.urls as string[]) ?? []).map((u) => [u, this.sign(u)])) }));
    r("GET", /^\/unfurl$/, (_m, _b, q) => this.preview(q.get("url") ?? ""));
    r("GET", /^\/recent$/, () => this.list(this.visits.map((v) => ({ v, p: this.pages.get(v.id) })).filter((x) => x.p && !x.p.meta.deleted_at).map(({ v, p }) => ({ ...this.summary(p!.meta), visited_at: v.at }))));
    r("GET", new RegExp(`^/pages/${id}/comments$`), (m) => this.list(this.comments.filter((c) => c.page_id === m[1] && !c.parent_id).map((c) => ({ ...c, replies: this.comments.filter((x) => x.thread_id === c.id && x.id !== c.id) }))));
    r("POST", new RegExp(`^/pages/${id}/comments$`), (m, b) => {
      const p = this.live(m[1]!);
      if (p.meta.my_level === "view") throw new ConnectError({ status: 403, code: "docs_level_required", message: "Commenting needs comment access", hint: "" });
      const cid = typeof b.id === "string" ? b.id : fakeId();
      const parent = (b.parent_id as string) ?? null;
      const root = parent ? this.comments.find((x) => x.id === parent) : undefined;
      const c: T.Comment = {
        id: cid, page_id: m[1]!, thread_id: root?.thread_id ?? cid, parent_id: parent, kind: root?.kind ?? ((b.kind as "page" | "inline") ?? "page"), body: b.body ?? null, body_text: String(b.markdown ?? ""),
        anchor: root ? null : ((b.anchor as T.Anchor) ?? null), resolved: null, author: this.me, agent: null, created_at: now(), edited_at: null, deleted: false, reactions: [],
      };
      this.comments.push(c);
      this.emit("comment", { page_id: m[1], comment_id: cid, thread_id: c.thread_id, op: "created" });
      return c;
    });
    r("POST", new RegExp(`^/comments/${id}/(resolve|reopen)$`), (m) => {
      const c = this.comments.find((x) => x.id === m[1]);
      if (!c) throw notFound();
      c.resolved = m[2] === "resolve" ? { at: now(), by: this.me } : null;
      return c;
    });
    r("GET", new RegExp(`^/pages/${id}/(versions|backlinks|attachments)$`), () => this.list([]));
    r("GET", new RegExp(`^/pages/${id}/access$`), (m) => {
      const p = this.live(m[1]!);
      return { restricted: p.meta.restricted, inherits_from: { kind: "space", page: null, space: this.spaceRef(p.meta.space_key) }, grants: [{ principal: "everyone", kind: "everyone", label: "Everyone", level: "view" }], space_admins: [], my_level: p.meta.my_level, can_manage: p.meta.my_level === "admin" };
    });
    r("POST", new RegExp(`^/pages/${id}/access-requests$`), () => ({ requested: true }));
    r("GET", /^\/quick$/, (_m, _b, q) => {
      const w = (q.get("q") ?? "").toLowerCase();
      const hits = [...this.pages.values()].map((p) => p.meta).filter((x) => !x.deleted_at && x.title.toLowerCase().includes(w)).slice(0, Number(q.get("limit") ?? 10));
      return { items: hits.map((x) => ({ id: x.id, title: x.title, icon: x.icon, space_key: x.space_key, space_name: this.space(x.space_key).name, parent_title: x.parent_id ? (this.pages.get(x.parent_id)?.meta.title ?? null) : null, edited_at: x.edited_at })) };
    });
    r("GET", /^\/search$/, (_m, _b, q) => {
      const w = (q.get("q") ?? "").toLowerCase();
      const by = q.get("author");
      const authorOf = (x: FakeMeta) => x.author ?? this.me;
      const hits = [...this.pages.values()].map((p) => p.meta).filter((x) => !x.deleted_at && x.title.toLowerCase().includes(w) && (!q.get("space") || x.space_key === q.get("space")) && (!by || authorOf(x).id === by || authorOf(x).email === by));
      return this.list(hits.map((x) => ({ page: { ...this.summary(x), space_name: this.space(x.space_key).name }, score: 1, title_highlights: [], snippet: { text: x.title, highlights: [] }, matched: "title", author: authorOf(x) })));
    });
    r("GET", /^__root__\/api\/v1\/people\/([^/]+)$/, (m) => {
      const personId = decodeURIComponent(m[1]!);
      const p = personId === this.me.id ? { id: personId, email: this.me.email, name: this.me.name, active: true } : this.people.get(personId);
      if (!p) throw notFound();
      return p;
    });
    r("GET", /^\/principals$/, (_m, _b, q) => {
      const w = (q.get("q") ?? "").toLowerCase();
      const all: T.Principal[] = [
        { principal: "everyone", kind: "everyone", label: "Everyone" },
        { principal: "department:software", kind: "department", value: "Software", label: "Software", member_count: 12 },
        // People by id, as candidate A answers (API.md §1): the email is the sublabel, a display line only.
        { principal: `person:${this.me.id}`, kind: "person", id: this.me.id, label: this.me.name, sublabel: this.me.email },
        { principal: `person:${GRACE_ID}`, kind: "person", id: GRACE_ID, label: "Grace Hopper", sublabel: "grace@example.com" },
      ];
      return { items: all.filter((p) => !w || p.label.toLowerCase().includes(w) || (p.sublabel ?? "").includes(w)) };
    });
    r("GET", /^\/notifications$/, () => ({ ...this.list(this.notifications), unread_count: this.notifications.filter((x) => !x.read_at).length }));
    r("POST", /^\/notifications\/read$/, (_m, b) => {
      for (const x of this.notifications) if (b.all || (b.ids as string[] | undefined)?.includes(x.id)) x.read_at ??= now();
      return { unread_count: this.notifications.filter((x) => !x.read_at).length };
    });
    r("GET", /^\/templates$/, () => this.list(this.templates));
  }
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
