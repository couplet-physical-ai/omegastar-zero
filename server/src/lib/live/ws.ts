/**
 * y-websocket peers (every room kind): one read loop plus one write task per connection.
 * Each binary message carries one or more y-protocol messages exactly as `y-websocket` sends them.
 * Text frames are ignored.
 *
 * Bun delivers a socket's frames as callbacks. [`Conn`] queues them in arrival order ([`Inbox`]).
 * The read loop consumes them one batch at a time, as the Rust read loop pulled them from the stream.
 * The writer waits on its sources: direct replies, the room broadcast, count acknowledgements,
 * the ping timer and the shutdown signal. It keeps one outstanding wait per source.
 * So nothing it waits on is lost or leaked.
 */

import { totalmem } from "node:os";

import type { ServerWebSocket } from "bun";
import type { WSContext, WSEvents, WSMessageEvent } from "hono/ws";
import { messagePermissionDenied } from "y-protocols/auth";
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from "y-protocols/sync";
import { z } from "zod";

import { OmzError, type PingEvents, logger, serde } from "../../core/index.ts";
import {
  type BroadcastReceiver,
  type BroadcastRecv,
  type MpscReceiver,
  type MpscSender,
  type WatchReceiver,
  mpsc,
  sleep,
  timeout,
} from "./sync.ts";
import { refused as strikeRefused } from "./depth/strikes.ts";
import { Acks, countMessage } from "./acks.ts";
import {
  type Applied,
  type Author,
  type AwarenessUpdate,
  type AwarenessUpdateEntry,
  type ClientID,
  type Durable,
  type Frame,
  type Gate,
  RESYNC_CLOSES,
  type Room,
  type RoomStore,
  SHUTDOWN_ACK_WAIT,
  SHUTDOWN_DRAIN,
  type StateVector,
  badUpdate,
  internal,
  nextPeerId,
  roomHeld,
} from "./room.ts";
import { type SValue, cursorOk, isObject, parseValue, writeValue } from "./presence.ts";

const log = logger("omz_docs::room::ws");

/** Largest accepted message or frame: images travel as `data:` URLs of up to 2 MiB inside one update. */
export const MAX_MESSAGE_BYTES = 8 << 20;
/** Server → client ping interval. */
export const PING_EVERY = 30_000; // ms
/** A peer that sends nothing (not even a pong) for this long is dropped. */
export const READ_TIMEOUT = 90_000; // ms
const SEND_TIMEOUT = 15_000; // ms
const DIRECT_CAPACITY = 32;
/** Frames read in one go when a peer has a backlog (their updates land as one transaction). */
const MAX_BATCH_FRAMES = 64;
const MAX_BATCH_BYTES = 1 << 20;
/** What one peer may still send after the shutdown close (with [`SHUTDOWN_DRAIN`], bounds the exit). */
const DRAIN_MAX_BYTES = 1 << 20;
/** How long a closing peer waits for the room to store what it sent. */
const CLOSE_FLUSH = 5_000; // ms
/** A peer whose update waits on one the room never got is asked to re-sync; still waiting after this, it is closed. */
const RESYNC_WAIT = 5_000; // ms
/** How long the end of a peer waits for its writer before abandoning it. */
const WRITER_JOIN = 2_000; // ms
/** How often a send under backpressure looks whether the socket took it (the core handler forwards no `drain`). */
const FLUSH_POLL = 10; // ms

/** Close codes the server sends; 4403 and 4404 mean "do not reconnect". */
export const close = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  INVALID: 1007,
  /** An update the room refuses (nested too deep, or content rooms do not hold) */
  POLICY: 1008,
  TOO_BIG: 1009,
  SERVER_ERROR: 1011,
  TOO_SLOW: 1013,
  /** The credential does not resolve: authenticate again, then reconnect. */
  UNAUTHENTICATED: 4401,
  REVOKED: 4403,
  DELETED: 4404,
  /** The caller's access level changed: refetch it, then reconnect. */
  LEVEL_CHANGED: 4409,
  /** An update that would grow the page past its size bound (`docs_page_full`); not a strike. */
  PAGE_FULL: 4413,
} as const;

/** 423 room_held with Retry-After: the room cannot take edits until an operator repairs its stored rows. */
export function heldOff(reason: string): Response {
  const res = roomHeld(reason).toResponse();
  res.headers.set("retry-after", "300");
  return res;
}

/** Socket URL options: `?ack=1` asks for durable acknowledgements (y-protocol message `DURABLE_TAG`). */
export interface SocketQuery {
  ack: string | null;
}

export const SocketQuery = {
  /** `Query<SocketQuery>` through core `queryParams`: `ack: Option<String>`, unknown keys ignored. */
  schema: serde(z.object({ ack: z.string().nullish() }), { name: "SocketQuery" }).transform(
    (q): SocketQuery => ({ ack: q.ack ?? null }),
  ),

  default(): SocketQuery {
    return { ack: null };
  },

  wantsAck(q: SocketQuery): boolean {
    return q.ack === "1" || q.ack === "true";
  },
};

type Outgoing = { kind: "Data"; bytes: Uint8Array } | { kind: "Close"; code: number; reason: string };

/** One socket's view of a room: who it is, whether its document updates count, and whose presence it may set. */
export interface Peer<S extends RoomStore = RoomStore> {
  room: Room<S>;
  /** Who `Kick` frames name: the live connection id. */
  person: string;
  /** Who the update log attributes this peer's writes to */
  author: Author;
  /** Aborted when the server shuts down (Rust `watch::Receiver<bool>` turning true). */
  closing: AbortSignal;
  /** False = read-only: sync updates from this peer are dropped (awareness still counts); may flip live */
  writable: Gate;
  /** Set = presence pinned to who the socket is (see [`Identity`]); canvases keep any state */
  identity: Identity | null;
  /** Opted in to durable acknowledgements (`?ack=1`); everyone else's traffic is unchanged */
  ack: boolean;
  /**
   * Which document the room holds (16 bytes, a uuid), for rooms whose document can be replaced. It is sent first
   * on `?ack=1` sockets as message [`EPOCH_TAG`], so a client holding another one merges nothing. Docs pages send none.
   */
  epoch?: Uint8Array;
}

/** y-protocol message tag of the epoch greeting (payload: the 16 raw bytes of a uuid). */
export const EPOCH_TAG = 101;

/** The epoch greeting: the tag, then the 16 bytes of `epoch` as they are. */
export function epochMessage(epoch: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + epoch.length);
  out[0] = EPOCH_TAG;
  out.set(epoch, 1);
  return out;
}

/** Who a socket is, for rooms that pin presence to it. States must carry `user.id == id`.
 *  `agent` is always the server's: this socket's agent, or none. */
export interface Identity {
  id: string;
  /** `{"id", "name"}` of the agent behind the socket's credential */
  agent: SValue | null;
}

/** Largest awareness state an identity-pinned room relays (bytes of its JSON). */
export const MAX_AWARENESS_STATE_BYTES = 8 * 1024;

// The peer's bookkeeping; `leave` runs however the peer ends.
interface PeerGuard {
  peer: number;
  controlled: Set<ClientID>;
  author: Author;
  writable: Gate;
  identity: Identity | null;
  /** When this peer was asked to re-sync for a missing dependency (performance.now()) */
  asked: number | null;
  /** Count acknowledgements (`?ack=1`) */
  acks: Acks | null;
}

/** What the socket delivered, in order. `end`: the peer's close (or the connection ended).
 *  `error`: a message over [`MAX_MESSAGE_BYTES`] (tungstenite's "Space limit exceeded"); nothing more is read. */
export type Incoming =
  | { kind: "binary"; bytes: Uint8Array }
  | { kind: "text" }
  | { kind: "ping" }
  | { kind: "pong" }
  | { kind: "end" }
  | { kind: "error"; message: string };

type Wake = "item" | "woken";

/** A socket's received frames, queued in order until the read loop takes them. */
export class Inbox {
  #items: Incoming[] = [];
  #head = 0;
  #finished = false;
  #interrupted = false;
  #waiter: ((why: Wake) => void) | null = null;

  /** Queues a frame; nothing is queued after an `end` or an `error` (the stream is over). */
  push(item: Incoming): void {
    if (this.#finished) {
      return;
    }
    if (item.kind === "end" || item.kind === "error") {
      this.#finished = true;
    }
    this.#items.push(item);
    this.#waiter?.("item");
  }

  /** The next frame already received (`now_or_never`). */
  tryNext(): Incoming | undefined {
    if (this.#head >= this.#items.length) {
      return undefined;
    }
    const item = this.#items[this.#head];
    this.#items[this.#head] = { kind: "text" };
    this.#head += 1;
    if (this.#head > 1024 && this.#head * 2 > this.#items.length) {
      this.#items = this.#items.slice(this.#head);
      this.#head = 0;
    }
    return item;
  }

  /** The next frame; `timeout` when none comes within `ms`, `woken` after [`Inbox.interrupt`]. */
  next(ms: number): Promise<Incoming | "timeout" | "woken"> {
    const ready = this.tryNext();
    if (ready !== undefined) {
      return Promise.resolve(ready);
    }
    if (this.#interrupted) {
      this.#interrupted = false;
      return Promise.resolve("woken");
    }
    if (ms <= 0) {
      return Promise.resolve("timeout");
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#waiter = null;
        resolve("timeout");
      }, ms);
      this.#waiter = (why) => {
        clearTimeout(timer);
        this.#waiter = null;
        if (why === "woken") {
          this.#interrupted = false;
          resolve("woken");
          return;
        }
        resolve(this.tryNext() ?? "woken");
      };
    });
  }

  /** Wakes a pending [`Inbox.next`] (or the next one) with `woken`. */
  interrupt(): void {
    this.#interrupted = true;
    this.#waiter?.("woken");
  }
}

function utf8Length(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/** The server end of one upgraded socket: what it received ([`Conn.inbox`]) and how to write to it. */
export class Conn {
  readonly inbox = new Inbox();
  #ws: ServerWebSocket<unknown> | null = null;
  #ended = false;
  /** The writer sent its close frame: the read side treats the writer as done. */
  closeSent = false;

  /** The socket is open (Bun calls `open` with it). */
  attach(ws: ServerWebSocket<unknown>): void {
    this.#ws = ws;
  }

  /** A data frame arrived (Bun gives binary as an ArrayBuffer or a Buffer, text as a string). */
  received(data: unknown): void {
    if (typeof data === "string") {
      const size = utf8Length(data);
      if (size > MAX_MESSAGE_BYTES) {
        this.inbox.push({ kind: "error", message: tooLong(size) });
        return;
      }
      this.inbox.push({ kind: "text" });
      return;
    }
    let bytes: Uint8Array;
    if (data instanceof Uint8Array) {
      bytes = data;
    } else if (data instanceof ArrayBuffer || data instanceof SharedArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
      return;
    }
    if (bytes.length > MAX_MESSAGE_BYTES) {
      this.inbox.push({ kind: "error", message: tooLong(bytes.length) });
      return;
    }
    this.inbox.push({ kind: "binary", bytes });
  }

  /** A ping or pong arrived: axum's stream yielded them as messages, so they count as traffic for the read
   *  timeout. */
  control(kind: "ping" | "pong"): void {
    this.inbox.push({ kind });
  }

  /** The socket closed (the peer's close, our own, or the connection dropped). */
  ended(): void {
    this.#ended = true;
    this.inbox.push({ kind: "end" });
  }

  /** Open for writing. */
  open(): boolean {
    return this.#ws !== null && !this.#ended && this.#ws.readyState === 1;
  }

  /** Sends one binary message and waits until the socket took it (Rust `sink.send` = feed + flush).
   *  False when it is closed, when `ms` pass first or when `abort` fires. */
  async send(bytes: Uint8Array, ms: number, abort?: AbortSignal): Promise<boolean> {
    const ws = this.#ws;
    if (ws === null || !this.open()) {
      return false;
    }
    const deadline = performance.now() + ms;
    // A queue past Bun's backpressure limit drops the message: wait for room first, as a full sink would.
    if (!(await this.#flushed(deadline, abort))) {
      return false;
    }
    const status = ws.sendBinary(bytes);
    if (status === 0) {
      return false;
    }
    return this.#flushed(deadline, abort);
  }

  /** Sends a ping with no payload, like `Message::Ping(Bytes::new())`. */
  async ping(ms: number, abort?: AbortSignal): Promise<boolean> {
    const ws = this.#ws;
    if (ws === null || !this.open()) {
      return false;
    }
    const deadline = performance.now() + ms;
    if (!(await this.#flushed(deadline, abort))) {
      return false;
    }
    ws.ping();
    return this.#flushed(deadline, abort);
  }

  async #flushed(deadline: number, abort?: AbortSignal): Promise<boolean> {
    const ws = this.#ws;
    if (ws === null) {
      return false;
    }
    while (ws.getBufferedAmount() > 0) {
      if (!this.open() || abort?.aborted === true || performance.now() >= deadline) {
        return false;
      }
      await sleep(Math.min(FLUSH_POLL, Math.max(1, deadline - performance.now())));
    }
    return this.open();
  }

  /** Sends the close frame. */
  close(code: number, reason: string): void {
    this.closeSent = true;
    this.inbox.interrupt();
    if (this.#ws !== null && this.open()) {
      this.#ws.close(code, reason);
    }
  }

  /** Drops the connection without a close frame (the Rust socket dropped without one). */
  terminate(): void {
    if (this.#ws !== null && !this.#ended && this.#ws.readyState !== 3) {
      this.#ws.terminate();
    }
  }
}

function tooLong(size: number): string {
  return `Space limit exceeded: Message too long: ${size} > ${MAX_MESSAGE_BYTES}`;
}

/** The hono WebSocket events of one socket, with core's ping/pong events.
 *  `start` runs once it opens; `gone` runs when it closes without opening. */
export function socketEvents(conn: Conn, start: () => void, gone: () => void): WSEvents & PingEvents {
  let opened = false;
  const events: WSEvents & PingEvents = {
    onOpen(_evt: Event, ws: WSContext) {
      // Bun's adapter hands the server socket over as `raw`.
      const raw = ws.raw as ServerWebSocket<unknown> | undefined;
      if (raw === undefined) {
        return;
      }
      opened = true;
      conn.attach(raw);
      start();
    },
    onMessage(evt: WSMessageEvent) {
      conn.received(evt.data);
    },
    onClose() {
      conn.ended();
      if (!opened) {
        gone();
      }
    },
    onPing() {
      conn.control("ping");
    },
    onPong() {
      conn.control("pong");
    },
  };
  return events;
}

interface Writer {
  done: Promise<void>;
  finished: boolean;
  abort: AbortController;
}

/** Serves one upgraded socket until it closes. Never rejects. */
export async function serve<S extends RoomStore>(p: Peer<S>, conn: Conn): Promise<void> {
  const room = p.room;
  const peer = nextPeerId();
  let bcast: BroadcastReceiver<Frame>;
  try {
    bcast = room.join();
  } catch (e) {
    // The room closed or left its registry before the socket opened.
    log.warn("a socket's room is gone", { kind: room.store().KIND, id: room.id, error: text(e) });
    const [code, reason] = loadFailed(room, e);
    conn.close(code, reason);
    return;
  }
  const acks = p.ack ? new Acks() : null;
  const tap: AckTap | null = acks === null ? null : { book: acks, stored: room.storedRx() };
  const guard: PeerGuard = {
    peer,
    controlled: new Set(),
    author: p.author,
    writable: p.writable,
    identity: p.identity,
    asked: null,
    acks,
  };
  const [direct, directRx] = mpsc<Outgoing>(DIRECT_CAPACITY);
  let writer: Writer | null = null;
  let writerDone = false;
  try {
    try {
      await greet(room, direct, p.ack, p.epoch ?? null);
      const out: Outbound = {
        direct: directRx,
        bcast,
        peer,
        person: p.person,
        closing: p.closing,
        ack: p.ack,
        tap,
      };
      writer = spawnWriter(conn, out);
      writerDone = await readLoop(room, conn, direct, guard, writer);
      if (writerDone && p.closing.aborted) {
        await drainOnShutdown(room, conn.inbox, guard);
      } else if (writerDone) {
        const [msgs] = drainReady(conn.inbox, []);
        await onMessages(room, msgs, direct, guard);
      }
    } finally {
      room.leave(guard.peer, guard.controlled);
    }
    direct.close();
    try {
      await room.waitFlushed(CLOSE_FLUSH);
    } catch (e) {
      log.warn("peer left before its updates were stored", { kind: room.store().KIND, id: room.id, error: text(e) });
    }
    if (!writerDone && writer !== null) {
      const joined = await timeout(WRITER_JOIN, writer.done);
      if (!joined.ok) {
        writer.abort.abort();
      }
    }
  } catch (e) {
    log.error("docs socket failed", { kind: room.store().KIND, id: room.id, peer, error: text(e) });
  } finally {
    direct.close();
    if (writer === null) {
      directRx.close();
      bcast.close();
      tap?.stored.close();
    }
    conn.terminate();
  }
}

function text(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// On `?ack=1` a count acknowledgement of 0 comes first: the server confirms what it stores.
// Rust awaits the greeting before it spawns the writer or reads the socket, so it takes no abort signal: neither
// the peer leaving, a kick nor the shutdown cancels it. It ends when the room frees, or with `db_busy` at the load
// deadline.
async function greet<S extends RoomStore>(
  room: Room<S>,
  direct: MpscSender<Outgoing>,
  ack: boolean,
  epoch: Uint8Array | null,
): Promise<void> {
  try {
    const msgs = await room.greeting(ack);
    const first = epoch === null ? [] : [epochMessage(epoch)];
    const all = ack ? [...first, countMessage(0), ...msgs] : msgs;
    for (const m of all) {
      direct.trySend({ kind: "Data", bytes: m });
    }
  } catch (e) {
    log.warn("room greeting failed", { kind: room.store().KIND, id: room.id, error: text(e) });
    const [code, reason] = loadFailed(room, e);
    direct.trySend({ kind: "Close", code, reason });
  }
}

// The close for a socket whose room cannot be read: 4404 when the document was deleted, else 1011 (reconnect).
function loadFailed<S extends RoomStore>(room: Room<S>, e: unknown): [number, string] {
  if (e instanceof OmzError && e.kind === "not_found") {
    return [close.DELETED, room.store().DELETED];
  }
  return [close.SERVER_ERROR, "load failed"];
}

// Returns true when the writer ended first (the socket is gone or a close was sent).
async function readLoop<S extends RoomStore>(
  room: Room<S>,
  conn: Conn,
  direct: MpscSender<Outgoing>,
  guard: PeerGuard,
  writer: Writer,
): Promise<boolean> {
  for (;;) {
    if (writer.finished || conn.closeSent) {
      return true;
    }
    // `time::timeout(READ_TIMEOUT, stream.next())`: a fresh bound per read, from the first read on; any frame
    // (pongs to the writer's pings included) ends the wait.
    const next = await conn.inbox.next(READ_TIMEOUT);
    if (next === "woken") {
      continue;
    }
    if (next === "timeout") {
      return false;
    }
    if (next.kind === "error") {
      return tooBig(next, direct);
    }
    const [msgs, failed] = drainReady(conn.inbox, [next]);
    if (!(await onMessages(room, msgs, direct, guard))) {
      return false;
    }
    if (failed !== null) {
      return tooBig(failed, direct);
    }
  }
}

// `msgs` plus every frame already received (a backlog), up to MAX_BATCH_FRAMES / MAX_BATCH_BYTES; a read error
// ends the batch. Never waits for the network.
function drainReady(inbox: Inbox, msgs: Incoming[]): [Incoming[], Extract<Incoming, { kind: "error" }> | null] {
  let bytes = msgs.reduce((n, m) => n + frameLen(m), 0);
  while (msgs.length < MAX_BATCH_FRAMES && bytes < MAX_BATCH_BYTES) {
    const m = inbox.tryNext();
    if (m === undefined) {
      break;
    }
    if (m.kind === "error") {
      return [msgs, m];
    }
    bytes += frameLen(m);
    msgs.push(m);
  }
  return [msgs, null];
}

/**
 * After the shutdown close, what the peer sent before it saw the close is stored like any frame (deploys keep
 * typing), until its close, a refusal, [`SHUTDOWN_DRAIN`] or [`DRAIN_MAX_BYTES`].
 * (Bun stops reading a socket once the server closed it, so this stores the frames already received.)
 */
async function drainOnShutdown<S extends RoomStore>(room: Room<S>, inbox: Inbox, g: PeerGuard): Promise<void> {
  const deadline = performance.now() + SHUTDOWN_DRAIN;
  let budget = DRAIN_MAX_BYTES;
  for (;;) {
    const msg = await inbox.next(deadline - performance.now());
    if (msg === "woken") {
      continue;
    }
    if (msg === "timeout" || msg.kind === "error") {
      return;
    }
    const [msgs] = drainReady(inbox, [msg]);
    budget = Math.max(0, budget - msgs.reduce((n, m) => n + frameLen(m), 0));
    const [updates, closed] = syncUpdates(msgs);
    if (!(await drainStore(room, g, updates, deadline)) || closed || budget === 0) {
      return;
    }
  }
}

// Stores drained updates like any others (scanner, write permission as of now, room caps); false once refused.
async function drainStore<S extends RoomStore>(
  room: Room<S>,
  g: PeerGuard,
  updates: Uint8Array[],
  deadline: number,
): Promise<boolean> {
  if (updates.length === 0) {
    return true;
  }
  const abort = new AbortController();
  let elapsed = false;
  const timer = setTimeout(
    () => {
      elapsed = true;
      abort.abort();
    },
    Math.max(0, deadline - performance.now()),
  );
  try {
    await room.applyRemoteGated(g.peer, g.author, updates, g.writable, abort.signal);
    return !elapsed;
  } catch (error) {
    if (elapsed) {
      return false;
    }
    log.warn("an update read after the shutdown close was refused", {
      kind: room.store().KIND,
      id: room.id,
      peer: g.peer,
      error: text(error),
    });
    countRefusal(room, g, { error, bytes: updates.reduce((n, u) => n + u.length, 0) });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// The document updates in `msgs` (nothing is answered after the close), and whether the peer's close is among them.
function syncUpdates(msgs: Incoming[]): [Uint8Array[], boolean] {
  const updates: Uint8Array[] = [];
  for (const msg of msgs) {
    if (msg.kind === "end") {
      return [updates, true];
    }
    if (msg.kind !== "binary") {
      continue;
    }
    const decoded = decodeFrame(msg.bytes);
    if (!decoded.ok) {
      continue;
    }
    for (const m of decoded.messages) {
      const u = updateOf(m);
      if (u !== null) {
        updates.push(u);
      }
    }
  }
  return [updates, false];
}

function updateOf(m: Message): Uint8Array | null {
  return m.kind === "sync" && (m.step === "step2" || m.step === "update") ? m.update : null;
}

function frameLen(m: Incoming): number {
  return m.kind === "binary" ? m.bytes.length : 0;
}

// A message over the limit closes the peer with 1009.
function tooBig(e: Extract<Incoming, { kind: "error" }>, direct: MpscSender<Outgoing>): boolean {
  if (e.message.includes("Space limit exceeded")) {
    direct.trySend({ kind: "Close", code: close.TOO_BIG, reason: "message too big" });
  }
  return false;
}

// False when the peer should be dropped.
async function onMessages<S extends RoomStore>(
  room: Room<S>,
  msgs: Incoming[],
  direct: MpscSender<Outgoing>,
  guard: PeerGuard,
): Promise<boolean> {
  const decoded: [Decoded, number][] = [];
  let open = true;
  for (const msg of msgs) {
    if (msg.kind === "binary") {
      decoded.push([decodeFrame(msg.bytes), msg.bytes.length]);
    } else if (msg.kind === "end") {
      open = false;
      break;
    }
  }
  const r = await handleAll(room, decoded, direct, guard);
  if (r === null) {
    return open;
  }
  const [code, reason] = closeFor(room, r.error);
  countRefusal(room, guard, r);
  log.debug("closing peer", { kind: room.store().KIND, id: room.id, peer: guard.peer, code, error: text(r.error) });
  await direct.send({ kind: "Close", code, reason });
  return false;
}

/** Why a peer's message closed it, and the message's size (an update batch's, else its frame's). */
interface Refused {
  error: unknown;
  bytes: number;
}

// A refused message (1008/1007) is a strike toward the hold on new sockets, whenever it is read.
// The store hears of every refusal, 4413 included; docs pages audit them.
function countRefusal<S extends RoomStore>(room: Room<S>, guard: PeerGuard, r: Refused): void {
  const [code, reason] = closeFor(room, r.error);
  if (code !== close.POLICY && code !== close.INVALID && code !== close.PAGE_FULL) {
    return;
  }
  log.warn("refused an update: closing peer", {
    kind: room.store().KIND,
    id: room.id,
    peer: guard.peer,
    error: text(r.error),
  });
  const kind = code === close.INVALID ? "invalid_message" : reason;
  const store = room.store();
  const [id, author, bytes] = [room.id, guard.author, r.bytes];
  void (async () => {
    try {
      await store.onRefused?.(id, author, kind, bytes);
    } catch (e) {
      log.error("a refused message's report failed", { kind: store.KIND, id, error: text(e) });
    }
  })();
  if (code === close.PAGE_FULL) {
    return;
  }
  const who = guard.author.api_key ?? guard.author.person;
  if (who !== null) {
    strikeRefused(room.id, who);
  }
}

function closeFor<S extends RoomStore>(room: Room<S>, e: unknown): [number, string] {
  if (e instanceof OmzError) {
    if (e.kind === "bad_request") {
      return [close.INVALID, "invalid message"];
    }
    if (e.kind === "domain") {
      const c = e.code;
      if (c === "room_too_deep" || c === "room_update_unsupported" || c === "docs_table_too_large") {
        return [close.POLICY, c];
      }
      if (c === "docs_page_full") {
        return [close.PAGE_FULL, "docs_page_full"];
      }
    }
    if (e.kind === "not_found") {
      return [close.DELETED, room.store().DELETED];
    }
  }
  return [close.SERVER_ERROR, "server error"];
}

/** One frame's messages, or why the whole frame is refused. */
export type Decoded = { ok: true; messages: Message[] } | { ok: false; error: OmzError };

// Messages in order; consecutive document updates are applied together, before anything that follows them.
async function handleAll<S extends RoomStore>(
  room: Room<S>,
  frames: [Decoded, number][],
  direct: MpscSender<Outgoing>,
  g: PeerGuard,
): Promise<Refused | null> {
  const batch: Uint8Array[] = [];
  for (const [frame, len] of frames) {
    if (!frame.ok) {
      return { error: frame.error, bytes: len };
    }
    for (const msg of frame.messages) {
      const u = updateOf(msg);
      if (u !== null) {
        batch.push(u);
        continue;
      }
      const flushed = await flush(room, batch, direct, g);
      if (flushed !== null) {
        return flushed;
      }
      try {
        await answer(room, msg, direct, g);
      } catch (error) {
        return { error, bytes: len };
      }
    }
  }
  return flush(room, batch, direct, g);
}

async function answer<S extends RoomStore>(
  room: Room<S>,
  msg: Message,
  direct: MpscSender<Outgoing>,
  g: PeerGuard,
): Promise<void> {
  const reply = await handleMessage(room, msg, g);
  if (reply !== null) {
    await sendDirect(direct, reply);
  }
}

// Applies the batched updates (refused at apply time when the peer is read-only), then re-sync bookkeeping.
async function flush<S extends RoomStore>(
  room: Room<S>,
  batch: Uint8Array[],
  direct: MpscSender<Outgoing>,
  g: PeerGuard,
): Promise<Refused | null> {
  if (batch.length === 0) {
    return null;
  }
  const updates = [...batch];
  const owed: StateVector = g.acks?.owed() ?? new Map();
  const bytes = updates.reduce((n, u) => n + u.length, 0);
  let taken;
  try {
    taken = await room.takeRemote(g.peer, g.author, updates, g.writable, owed);
  } catch (error) {
    return { error, bytes };
  }
  g.acks?.record(updates.length, taken);
  batch.length = 0;
  try {
    await resync(room, taken.applied, direct, g);
  } catch (error) {
    return { error, bytes: 0 };
  }
  return null;
}

// A dependency the room never got: ask the sender for what it has (SyncStep1); close it if that does not help.
async function resync<S extends RoomStore>(
  room: Room<S>,
  applied: Applied,
  direct: MpscSender<Outgoing>,
  g: PeerGuard,
): Promise<void> {
  if (!applied.missing) {
    g.asked = null;
    return;
  }
  if (applied.added && g.asked === null) {
    g.asked = performance.now();
    log.warn("update waits on a missing one: asking to re-sync", { kind: room.store().KIND, id: room.id, peer: g.peer });
    // No abort signal: the read loop's `select!` races the writer only while it waits for a frame (as `readLoop`).
    await sendDirect(direct, await room.syncStep1());
    return;
  }
  if (g.asked !== null && performance.now() - g.asked > RESYNC_WAIT) {
    RESYNC_CLOSES.value += 1;
    log.warn("still missing after a re-sync: closing", { kind: room.store().KIND, id: room.id, peer: g.peer });
    throw internal("missing updates after a re-sync");
  }
}

// What to answer the sender directly, if anything; auth is decided at upgrade time and custom tags are ignored.
async function handleMessage<S extends RoomStore>(room: Room<S>, msg: Message, g: PeerGuard): Promise<Uint8Array | null> {
  switch (msg.kind) {
    case "sync":
      // No abort signal: handling read frames runs to its end in Rust (outside the read loop's `select!`).
      return msg.step === "step1" ? room.syncStep2(msg.sv) : null;
    case "awareness": {
      const update = ownStates(msg.update, g.identity, g.controlled, (c) => room.hasPresence(c));
      room.applyAwareness(g.peer, update, g.controlled);
      return null;
    }
    case "awarenessQuery":
      return room.awarenessMessage();
    case "auth":
    case "custom":
      return null;
  }
}

// With an identity, states carry `user.id` = that identity and fit the bound.
// `agent` is the server's to set, so a client's is dropped.
// A peer changes or removes only its own clients' states: no presence spoofing or takeover.
export function ownStates(
  update: AwarenessUpdate,
  identity: Identity | null,
  controlled: Set<ClientID>,
  taken: (client: ClientID) => boolean,
): AwarenessUpdate {
  for (const [client, e] of update.clients) {
    if (!wellFormed(e.json)) {
      update.clients.delete(client);
    }
  }
  if (identity === null) {
    return update;
  }
  for (const [client, e] of update.clients) {
    const mine = controlled.has(client);
    const pinned = pinnedState(e.json, identity);
    let keep = false;
    if (pinned.kind === "Removal") {
      keep = mine;
    } else if (pinned.kind === "Keep" && (mine || !taken(client))) {
      e.json = pinned.json;
      keep = true;
    }
    if (!keep) {
      update.clients.delete(client);
    }
  }
  return update;
}

/** Every room relays only states that are a JSON object or null (anything else can break peers' editors). */
function wellFormed(json: string): boolean {
  try {
    const v = parseValue(json);
    return v === null || isObject(v);
  } catch {
    return false;
  }
}

type Pinned = { kind: "Removal" } | { kind: "Keep"; json: string } | { kind: "Drop" };

function pinnedState(json: string, me: Identity): Pinned {
  if (utf8Length(json) > MAX_AWARENESS_STATE_BYTES) {
    return { kind: "Drop" };
  }
  let v: SValue;
  try {
    v = parseValue(json);
  } catch {
    return { kind: "Drop" };
  }
  if (v === null) {
    return { kind: "Removal" };
  }
  if (!isObject(v)) {
    return { kind: "Drop" };
  }
  const user = v.get("user");
  const id = isObject(user) ? user.get("id") : undefined;
  const mine = typeof id === "string" && id === me.id;
  if (!mine || !cursorOk(v.get("cursor"))) {
    return { kind: "Drop" };
  }
  v.delete("agent");
  if (me.agent !== null) {
    v.set("agent", me.agent);
  }
  return { kind: "Keep", json: writeValue(v) };
}

async function sendDirect(direct: MpscSender<Outgoing>, msg: Uint8Array): Promise<void> {
  if (!(await direct.send({ kind: "Data", bytes: msg }))) {
    throw internal("peer writer gone: channel closed");
  }
}

interface Outbound {
  direct: MpscReceiver<Outgoing>;
  bcast: BroadcastReceiver<Frame>;
  peer: number;
  person: string;
  closing: AbortSignal;
  ack: boolean;
  tap: AckTap | null;
}

/** The writer's side of count acknowledgements: this socket's book and the room's stored counter. */
interface AckTap {
  book: Acks;
  stored: WatchReceiver<Durable>;
}

type Outcome =
  | { kind: "Send"; bytes: Uint8Array }
  | { kind: "Ping" }
  | { kind: "Skip" }
  | { kind: "Close"; close: [number, string] | null };

/** One wait on a source, kept across loop turns until it resolves (a dropped wait could lose what it took). */
class Slot<T> {
  #pending = false;
  #ready = false;
  #value: T | undefined;
  #live = true;

  constructor(
    private readonly make: () => Promise<T>,
    private readonly wake: () => void,
  ) {}

  arm(): void {
    if (this.#pending || this.#ready || !this.#live) {
      return;
    }
    this.#pending = true;
    this.make().then(
      (value) => {
        this.#pending = false;
        this.#ready = true;
        this.#value = value;
        this.wake();
      },
      (error: unknown) => {
        this.#pending = false;
        this.#live = false;
        log.error("a docs socket source failed", { error: text(error) });
        this.wake();
      },
    );
  }

  take(): { value: T } | null {
    if (!this.#ready) {
      return null;
    }
    this.#ready = false;
    const value = this.#value as T;
    this.#value = undefined;
    return { value };
  }

  /** Never armed again (Rust: a branch that stays pending). */
  retire(): void {
    this.#live = false;
  }
}

/** Wakes the writer: one stored wake-up, one waiter (tokio's select over the sources). */
class Wakeup {
  #ready = false;
  #resolve: (() => void) | null = null;

  readonly wake = (): void => {
    const r = this.#resolve;
    if (r !== null) {
      this.#resolve = null;
      r();
    } else {
      this.#ready = true;
    }
  };

  wait(): Promise<void> {
    if (this.#ready) {
      this.#ready = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.#resolve = resolve;
    });
  }
}

function spawnWriter(conn: Conn, out: Outbound): Writer {
  const abort = new AbortController();
  const writer: Writer = { done: Promise.resolve(), finished: false, abort };
  writer.done = (async () => {
    try {
      await writeLoop(conn, out, abort.signal);
    } catch (e) {
      log.error("docs socket writer failed", { error: text(e) });
    } finally {
      out.direct.close();
      out.bcast.close();
      out.tap?.stored.close();
      writer.finished = true;
      conn.inbox.interrupt();
    }
  })();
  return writer;
}

// Before a close the server sends: the count of what is stored (at shutdown after a bounded wait for it).
async function finalAck(conn: Conn, tap: AckTap | null, code: number, abort: AbortSignal): Promise<void> {
  if (tap === null) {
    return;
  }
  if (code === close.GOING_AWAY) {
    const last = tap.book.lastTicket();
    if (last !== null) {
      await timeout(
        SHUTDOWN_ACK_WAIT,
        tap.stored.waitFor((d) => d.stored >= last),
      );
    }
  }
  const n = tap.book.due(tap.stored.borrow().stored);
  if (n === null) {
    return;
  }
  await conn.send(countMessage(n), SHUTDOWN_ACK_WAIT, abort);
}

async function writeLoop(conn: Conn, out: Outbound, abort: AbortSignal): Promise<void> {
  const wakeup = new Wakeup();
  const direct = new Slot(() => out.direct.recv(), wakeup.wake);
  const bcast = new Slot(() => out.bcast.recv(), wakeup.wake);
  const tap = out.tap;
  const stored = tap === null ? null : new Slot(() => tap.stored.changed(), wakeup.wake);
  const nudged = tap === null ? null : new Slot(() => tap.book.nudged(), wakeup.wake);
  // `interval_at(now + PING_EVERY, PING_EVERY)` with `MissedTickBehavior::Delay`.
  let pingAt = performance.now() + PING_EVERY;
  let pingDue = false;
  let pingTimer: ReturnType<typeof setTimeout> | null = null;
  const armPing = (): void => {
    pingTimer = setTimeout(
      () => {
        pingTimer = null;
        pingDue = true;
        wakeup.wake();
      },
      Math.max(0, pingAt - performance.now()),
    );
  };
  armPing();
  const onStop = (): void => wakeup.wake();
  out.closing.addEventListener("abort", onStop);
  abort.addEventListener("abort", onStop);
  let closeWith: [number, string] | null = null;
  try {
    for (;;) {
      if (abort.aborted) {
        return;
      }
      direct.arm();
      bcast.arm();
      stored?.arm();
      nudged?.arm();
      const outcome = nextOutgoing(out, direct, bcast, stored, nudged, pingDue, tap);
      if (outcome === null) {
        await wakeup.wait();
        continue;
      }
      if (outcome.kind === "Skip") {
        continue;
      }
      if (outcome.kind === "Close") {
        closeWith = outcome.close;
        break;
      }
      let sent: boolean;
      if (outcome.kind === "Ping") {
        pingDue = false;
        const now = performance.now();
        pingAt = now > pingAt + 5 ? now + PING_EVERY : pingAt + PING_EVERY;
        armPing();
        sent = await conn.ping(SEND_TIMEOUT, abort);
      } else {
        sent = await conn.send(outcome.bytes, SEND_TIMEOUT, abort);
      }
      if (!sent) {
        return;
      }
    }
    if (closeWith !== null) {
      const [code, reason] = closeWith;
      if (code !== close.NORMAL) {
        await finalAck(conn, tap, code, abort);
      }
      // tungstenite read on after our close frame: until the peer's close at shutdown, else what was received.
      // Bun drops every frame that arrives after it. One turn of the event loop comes first.
      // Frames that already reached this host land in the inbox, where the read side stores them.
      await sleep(0);
      if (!abort.aborted) {
        conn.close(code, reason);
      }
    }
  } finally {
    if (pingTimer !== null) {
      clearTimeout(pingTimer);
    }
    out.closing.removeEventListener("abort", onStop);
    abort.removeEventListener("abort", onStop);
  }
}

// The first source with something to say. tokio picks among ready branches at random; the start rotates here, so
// no source starves another (a busy broadcast never holds back a ping, an acknowledgement or the shutdown close).
let rotation = 0;

function nextOutgoing(
  out: Outbound,
  direct: Slot<Outgoing | null>,
  bcast: Slot<BroadcastRecv<Frame>>,
  stored: Slot<boolean> | null,
  nudged: Slot<void> | null,
  pingDue: boolean,
  tap: AckTap | null,
): Outcome | null {
  const sources: (() => Outcome | null)[] = [
    () => {
      const d = direct.take();
      if (d === null) {
        return null;
      }
      const o = d.value;
      if (o === null) {
        return { kind: "Close", close: [close.NORMAL, ""] };
      }
      return o.kind === "Data" ? { kind: "Send", bytes: o.bytes } : { kind: "Close", close: [o.code, o.reason] };
    },
    () => {
      const f = bcast.take();
      return f === null ? null : onFrame(f.value, out.peer, out.person, out.ack);
    },
    () => {
      if (tap === null || stored === null || nudged === null) {
        return null;
      }
      const s = stored.take();
      if (s !== null && !s.value) {
        // The room's counter is gone: that branch never completes again.
        stored.retire();
      }
      const n = s !== null && s.value ? s : nudged.take();
      if (n === null) {
        return null;
      }
      const count = tap.book.due(tap.stored.borrowAndUpdate().stored);
      return count === null ? { kind: "Skip" } : { kind: "Send", bytes: countMessage(count) };
    },
    () => (pingDue ? { kind: "Ping" } : null),
    () => (out.closing.aborted ? { kind: "Close", close: [close.GOING_AWAY, "server shutting down"] } : null),
  ];
  rotation = (rotation + 1) % sources.length;
  for (let i = 0; i < sources.length; i += 1) {
    const outcome = (sources[(rotation + i) % sources.length] as () => Outcome | null)();
    if (outcome !== null) {
      return outcome;
    }
  }
  return null;
}

function onFrame(f: BroadcastRecv<Frame>, peer: number, person: string, ack: boolean): Outcome {
  if (f.ok) {
    return route(f.value, peer, person, ack);
  }
  if (f.error === "lagged") {
    return { kind: "Close", close: [close.TOO_SLOW, "too slow"] };
  }
  return { kind: "Close", close: [close.GOING_AWAY, ""] };
}

function route(frame: Frame, peer: number, person: string, ack: boolean): Outcome {
  switch (frame.kind) {
    case "Data":
      if (frame.origin === peer && !frame.echo) {
        return { kind: "Skip" };
      }
      return { kind: "Send", bytes: frame.bytes };
    case "Durable":
    case "Near":
      return ack ? { kind: "Send", bytes: frame.bytes } : { kind: "Skip" };
    case "Kick":
      if (frame.spare !== peer && (frame.person === null || frame.person === person)) {
        return { kind: "Close", close: [frame.code, frame.reason] };
      }
      return { kind: "Skip" };
  }
}

/** A y-protocol message (yrs `Message`). Decoding only splits the frame: the room gates every update before it applies. */
export type Message =
  | { kind: "sync"; step: "step1"; sv: StateVector }
  | { kind: "sync"; step: "step2" | "update"; update: Uint8Array }
  | { kind: "awareness"; update: AwarenessUpdate }
  | { kind: "auth"; reason: string | null }
  | { kind: "awarenessQuery" }
  | { kind: "custom"; tag: number; data: Uint8Array };

// y-websocket's message types (y-protocols exports only the sync steps and auth reasons).
const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_AUTH = 2;
const MSG_QUERY_AWARENESS = 3;

/** yrs `read::Error::EndOfBuffer`. The message reader stops at it without an error. */
class EndOfBuffer extends Error {}

/** Any other yrs read error, with its Display text. */
class ReadError extends Error {}

const INVALID_VAR_INT = "failed to decode variable length integer";
const UNEXPECTED_VALUE = "while reading, an unexpected value was found";
const NO_MEMORY = "failed to allocate memory: memory allocation failed because";
const MASK_64 = (1n << 64n) - 1n;
const ISIZE_MAX = (1n << 63n) - 1n;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** The y-protocol reader of yrs 0.28 (`DecoderV1` over the frame's bytes). */
class Reader {
  pos = 0;
  constructor(readonly buf: Uint8Array) {}

  u8(): number {
    const b = this.buf[this.pos];
    if (b === undefined) {
      throw new EndOfBuffer();
    }
    this.pos += 1;
    return b;
  }

  exact(len: number): Uint8Array {
    if (this.pos + len > this.buf.length) {
      throw new EndOfBuffer();
    }
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  // `read_var_u64`: 7 bits a byte. Shifts wrap at 64 bits. More than 70 bits is an error.
  varU64(): bigint {
    let num = 0n;
    let len = 0;
    for (;;) {
      const r = this.u8();
      num = (num | (BigInt(r & 0x7f) << BigInt(len % 64))) & MASK_64;
      len += 7;
      if (r < 0x80) {
        return num;
      }
      if (len > 70) {
        throw new ReadError(INVALID_VAR_INT);
      }
    }
  }

  // `read_var_u32`: shifts wrap at 32 bits, as Yjs does. More than 70 bits is an error.
  varU32(): number {
    let num = 0;
    let len = 0;
    for (;;) {
      const r = this.u8();
      num = (num | ((r & 0x7f) << (len & 31))) >>> 0;
      len += 7;
      if (r < 0x80) {
        return num;
      }
      if (len > 70) {
        throw new ReadError(INVALID_VAR_INT);
      }
    }
  }

  // A message type, sync step or auth reason: a var u32 that must fit a byte.
  varU8(): number {
    const v = this.varU32();
    if (v > 0xff) {
      throw new ReadError(INVALID_VAR_INT);
    }
    return v;
  }

  buffer(): Uint8Array {
    return this.exact(this.varU32());
  }

  string(): string {
    const bytes = this.buffer();
    try {
      return UTF8.decode(bytes);
    } catch {
      throw new ReadError(UNEXPECTED_VALUE);
    }
  }
}

// hashbrown's `try_reserve(len)` on an empty map of `size`-byte entries, which yrs runs before it reads the entries.
// It fails on a capacity overflow. It fails on an allocation larger than this machine's memory, which Linux refuses.
function reserve(len: bigint, size: number): void {
  if (len < 15n) {
    return;
  }
  if (len * 8n > MASK_64) {
    throw new ReadError(`${NO_MEMORY} the computed capacity exceeded the collection's maximum`);
  }
  const adjusted = (len * 8n) / 7n;
  let buckets = 1n;
  while (buckets < adjusted) {
    buckets <<= 1n;
  }
  const bytes = buckets * BigInt(size) + buckets + 16n;
  if (bytes > ISIZE_MAX - 15n) {
    throw new ReadError(`${NO_MEMORY} the computed capacity exceeded the collection's maximum`);
  }
  if (bytes > BigInt(totalmem())) {
    throw new ReadError(`${NO_MEMORY} the memory allocator returned an error`);
  }
}

// `ClientID::new(value)` in a release build keeps the id's low 53 bits; the debug-only assertion is off.
// So ids that differ above bit 53 are the same client.
const CLIENT_ID_BITS = (1n << 53n) - 1n;

function clientId(value: bigint): ClientID {
  return Number(value & CLIENT_ID_BITS);
}

// `StateVector::decode_v1`: a HashMap<ClientID, u32> of 16-byte entries.
function decodeStateVector(buf: Uint8Array): StateVector {
  const r = new Reader(buf);
  const len = r.varU32();
  reserve(BigInt(len), 16);
  const sv: StateVector = new Map();
  for (let i = 0; i < len; i += 1) {
    const client = clientId(r.varU64());
    const clock = r.varU32();
    sv.set(client, clock);
  }
  return sv;
}

// `AwarenessUpdate::decode_v1`: a HashMap<ClientID, AwarenessUpdateEntry> of 32-byte entries.
function decodeAwarenessUpdate(buf: Uint8Array): AwarenessUpdate {
  const r = new Reader(buf);
  const len = r.varU64();
  reserve(len, 32);
  const clients = new Map<ClientID, AwarenessUpdateEntry>();
  for (let i = 0n; i < len; i += 1n) {
    const client = clientId(r.varU64());
    const clock = r.varU32();
    const json = r.string();
    clients.set(client, { clock, json });
  }
  return { clients };
}

function decodeMessage(r: Reader): Message {
  const tag = r.varU8();
  switch (tag) {
    case MSG_SYNC: {
      const step = r.varU8();
      if (step === messageYjsSyncStep1) {
        return { kind: "sync", step: "step1", sv: decodeStateVector(r.buffer()) };
      }
      if (step === messageYjsSyncStep2) {
        return { kind: "sync", step: "step2", update: r.buffer() };
      }
      if (step === messageYjsUpdate) {
        return { kind: "sync", step: "update", update: r.buffer() };
      }
      throw new ReadError(UNEXPECTED_VALUE);
    }
    case MSG_AWARENESS:
      return { kind: "awareness", update: decodeAwarenessUpdate(r.buffer()) };
    case MSG_AUTH:
      return { kind: "auth", reason: r.varU8() === messagePermissionDenied ? r.string() : null };
    case MSG_QUERY_AWARENESS:
      return { kind: "awarenessQuery" };
    default:
      return { kind: "custom", tag, data: r.buffer() };
  }
}

/**
 * Decodes every y-protocol message in one WebSocket frame (yrs `MessageReader`).
 * Reading stops quietly where the buffer ends, even inside a message.
 * Any other read error refuses the whole frame (400 `docs_bad_update`).
 */
export function decodeFrame(bytes: Uint8Array): Decoded {
  const r = new Reader(bytes);
  const messages: Message[] = [];
  for (;;) {
    try {
      messages.push(decodeMessage(r));
    } catch (e) {
      if (e instanceof EndOfBuffer) {
        return { ok: true, messages };
      }
      const why = e instanceof ReadError ? e.message : text(e);
      return { ok: false, error: badUpdate(`undecodable message: ${why}`) };
    }
  }
}
