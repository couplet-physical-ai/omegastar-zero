// A room's live document: a Y.Doc synced with its room (the y-websocket protocol with the room's acknowledgements,
// API.md §9) over this window's socket: the browser's WebSocket on the web, the Rust relay in the Tauri app.
// Reconnects with backoff; view and comment callers get a read-only room (the server drops their document updates)
// but still show up in presence. Docs pages and Drive files use it alike: the module picks the room (its socket
// factory and id); everything here is the room protocol.

import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import * as sync from "y-protocols/sync";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import type { RoomSocket, SocketFactory } from "./socket";
import { BOUND_MS, covers, endClocks, merge, vectorOf, type Saving, type Vector } from "./saved";
import { BUSY_RETRY_MS, INVALID_UPDATE, NO_GREETING, PAGE_FULL, REPLACED, LEVEL_CHANGED, REFUSED_RETRY_MS, REFUSED_UPDATE, TERMINAL_CODES, TOO_MANY, UPDATE_REFUSED } from "./codes";

/** What the room is known to hold, for working out this window's unsent changes. */
export interface ServerState {
  /** The server's state vector (its SyncStep1, or a state read). */
  stateVector: Uint8Array;
  /** Any server update carrying its delete set: without it, deletions of what the server already had are not counted. */
  update?: Uint8Array;
}

/** An update's delete set alone (its structs dropped): how a room's deletions are kept without its content. */
const deletesOnly = (u: Uint8Array) => Y.diffUpdate(u, Y.encodeStateVectorFromUpdate(u));

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_AUTH = 2;
const MSG_QUERY_AWARENESS = 3;
/** What the room's store holds (`?ack=1`, API.md §9): the stored state vector (lib0 v1). Never a saved-state signal
 *  (a deletion moves no vector); the kept record compares against it. */
export const MSG_DURABLE = 100;
/** The server stored this socket's first N update messages (step 2s and updates, numbered from 1 in send order):
 *  varUint N; its greeting (N = 0) comes before its step 1. Saved only from this. */
export const MSG_STORED = 102;
/** How full the page is (API.md §9): varUint stored bytes, varUint limit; sent past 75 % and in the greeting. */
export const MSG_FULL = 103;
/** First frame of an ?ack=1 socket: the room's document epoch (16 raw bytes, a uuid). */
export const MSG_EPOCH = 101;

export const RETRY_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** A hidden page lets go of its room after this long (the 8 kept-mounted tabs don't hold 8 rooms). */
export const IDLE_HIDDEN_MS = 120_000;

export type LiveStatus = "connecting" | "live" | "offline" | "gone";

export interface LiveState {
  status: LiveStatus;
  /** The room's first full sync since this provider started. */
  synced: boolean;
  readOnly: boolean;
  /** Local edits the room hasn't confirmed (sent while offline, or since the last sync). */
  unsent: boolean;
  /** Set once the server shut the room for good (a TERMINAL code). */
  gone: number | null;
  /** The socket was refused before it opened and REST named the reason (a 404 there also hides "no access"). */
  goneAsked?: boolean;
  /** Failed attempts since the last good connection. */
  attempt: number;
  /** Rejoining after a hidden tab let its room go: hold edits until the room's state is in (or the room fails). */
  resyncing: boolean;
  /** This window's changes against what the room is known to hold (saved.ts). */
  saving?: Saving;
  /** The room refused this tab: the page is open in too many sockets (4429); retried on a long backoff. */
  busy?: boolean;
  /** The room refused an update (1008/1007, 4413 page full) with this reason: read-only from then on, nothing more is sent. */
  refused?: string;
  /** The room said the page is past 75 % of what a page may store (type 103). */
  full?: { bytes: number; limit: number };
}

export interface ProviderOptions {
  connect: SocketFactory;
  readOnly?: boolean;
  /** 4409: re-read the page's level; resolves to "read-only now" (the room rejoins after it). */
  onLevelChanged?(): Promise<boolean | void> | void;
  /** A socket that never opened (a refused upgrade looks like 1006 in a browser): ask REST once what it was.
   *  Resolves to 4401/4403/4404, or null for a network problem. */
  probe?(): Promise<number | null>;
  /** The document this window's doc came from (the page's `doc_epoch`, or the disk copy's): another one in the
   *  room's greeting means it was replaced; nothing is merged or sent. */
  epoch?: string | null;
  /** The room named its document epoch (store it with the disk copy). */
  onEpoch?(epoch: string): void;
  /** This server names epochs (the page read carried doc_epoch): a socket whose first frame isn't the greeting is
   *  shut (NO_GREETING), never taken for an older server's. */
  expectEpoch?: boolean;
  /** The disk copy held changes the server never confirmed (its kept record: the vector the room held then): they
   *  are owed until a confirmed message carries them, from when the copy is loaded (diskLoaded). */
  keptVector?: Uint8Array | null;
  /** Timers (tests swap them). */
  wait?(ms: number, fn: () => void): ReturnType<typeof setTimeout>;
  clear?(h: ReturnType<typeof setTimeout>): void;
  random?(): number;
}

export class LiveProvider {
  readonly awareness: Awareness;
  private socket: RoomSocket | null = null;
  private open = false;
  private handshake = { answered: false, received: false };
  private state: LiveState;
  private fns = new Set<(s: LiveState) => void>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** Read-only from the person's level (setReadOnly), the server's word (auth message), a 4409 not yet re-read. */
  private levelRO: boolean;
  private serverRO = false;
  /** Refused updates on this provider: each one starts the reconnect ladder higher (never reset by a join). */
  private refusals = 0;
  private refusedWhy: string | null = null;
  private hold = false;
  /** What the room is known to hold (null before its first step 1): only what it sent says so. */
  private serverSV: Vector | null = null;
  /** Whether this socket's server confirms stored messages: "yes" once its count greeting came (before its step 1),
   *  "no" when its step 1 came first (it never confirms, so never Saved), "unknown" until then. */
  private counting: "unknown" | "yes" | "no" = "unknown";
  /** Update messages sent on this socket, and how many of them the server says are stored. */
  private sentMsgs = 0;
  private storedMsgs = 0;
  /** This window's changes not confirmed stored, deletions included: each with the number of the message on this
   *  socket that carried it (null: none has yet). Saved is exactly this list being empty after a confirmation. */
  private owed: Owed[] = [];
  /** Owed from the disk copy at open (its kept record), sent once the copy is loaded. */
  private keptVector: Uint8Array | null;
  private diskReady: boolean;
  /** The last stored vector the server sent (MSG_DURABLE), for the kept record; null until one came. */
  private stored: Vector | null = null;
  /** This window's changes the server confirmed stored: their ends and deletions (Copy's text leaves them out). */
  private confirmedSV: Vector = new Map();
  private confirmedDS: Uint8Array | null = null;
  /** Owed changes confirmed so far, and that number when progress was last seen (the 5 s bound restarts on it). */
  private confirmed = 0;
  private lastDone = 0;
  /** The room's frames since its last step 2 (whose delete set is the room's whole one), folded every 64. */
  private heard: Uint8Array[] = [];
  private heardDS: Uint8Array | null = null;
  private boundTimer: ReturnType<typeof setTimeout> | null = null;
  private resynced = false;
  private wait: NonNullable<ProviderOptions["wait"]>;
  private clear: NonNullable<ProviderOptions["clear"]>;
  private random: () => number;

  constructor(
    readonly roomId: string,
    readonly doc: Y.Doc,
    private o: ProviderOptions,
  ) {
    this.awareness = new Awareness(doc);
    this.levelRO = !!o.readOnly;
    this.state = { status: "connecting", synced: false, readOnly: this.levelRO, unsent: false, gone: null, attempt: 0, resyncing: false };
    this.wait = o.wait ?? ((ms, fn) => setTimeout(fn, ms));
    this.clear = o.clear ?? ((h) => clearTimeout(h));
    this.random = o.random ?? Math.random;
    this.keptVector = o.keptVector ?? null;
    this.diskReady = !this.keptVector;
    if (this.keptVector) this.owe(KEPT, null);
    doc.on("update", this.onDocUpdate);
    this.awareness.on("update", this.onAwareness);
  }

  /** The room's id (a page id in Docs). */
  get pageId(): string {
    return this.roomId;
  }

  get current(): LiveState {
    return this.state;
  }

  onState(fn: (s: LiveState) => void): () => void {
    this.fns.add(fn);
    return () => void this.fns.delete(fn);
  }

  private set(p: Partial<LiveState>) {
    const next = { ...this.state, ...p };
    if (Object.keys(p).every((k) => next[k as keyof LiveState] === this.state[k as keyof LiveState])) return;
    this.state = next;
    for (const f of Array.from(this.fns)) f(next);
  }

  /** The person's level allows writing or not (a 4409 hold ends only when the provider re-read the level). */
  setReadOnly(readOnly: boolean) {
    const changed = readOnly !== this.levelRO;
    this.levelRO = readOnly;
    const before = this.state;
    this.lock();
    // A level change is news even when read-only already held (a 4409 hold): listeners act on the level.
    if (changed && this.state === before) for (const f of Array.from(this.fns)) f(this.state);
  }

  /** Read-only because of the level (not a passing hold or a closed room). */
  get levelReadOnly(): boolean {
    return this.levelRO;
  }

  /** What the room is known to hold of this window's edits: the stored vector with acks, else the room's (null: unknown). */
  knownVector(): Uint8Array | null {
    const known = this.stored ?? this.serverSV;
    return known ? Y.encodeStateVector(known) : null;
  }

  /** The disk copy is in the doc: what its kept record owes can be sent now. */
  diskLoaded() {
    if (this.diskReady) return;
    this.diskReady = true;
    if (this.state.status === "live") this.resend();
  }

  /** The first join of this provider sent edits the room lacked (a disk copy's, or typed before it synced). */
  sentOnJoin = false;
  private joined = false;

  /** The room's state vector as far as this window knows it (null before the first sync). */
  serverStateVector(): Uint8Array | null {
    if (!this.serverSV) return null;
    const known: Vector = new Map(this.serverSV);
    merge(known, this.confirmedSV);
    if (this.stored) merge(known, this.stored);
    return Y.encodeStateVector(known);
  }

  /** The room's vector and delete set as far as this window knows them, for unsentChanges (null before a sync). */
  serverState(): ServerState | null {
    const stateVector = this.serverStateVector();
    if (!stateVector) return null;
    const update = this.deleteSet();
    return update ? { stateVector, update } : { stateVector };
  }

  private hear(body: Uint8Array, whole: boolean) {
    if (whole) [this.heard, this.heardDS] = [[], null];
    this.heard.push(body);
    if (this.heard.length > 64) [this.heardDS, this.heard] = [this.deleteSet(), []];
  }

  private deleteSet(): Uint8Array | null {
    const parts = [...(this.heardDS ? [this.heardDS] : []), ...this.heard.map(deletesOnly), ...(this.confirmedDS ? [this.confirmedDS] : [])];
    return parts.length ? Y.mergeUpdates(parts) : null;
  }

  private lock(p: Partial<LiveState> = {}) {
    const gone = p.gone !== undefined ? p.gone : this.state.gone;
    this.set({ ...p, readOnly: this.levelRO || this.serverRO || this.hold || this.refusedWhy !== null || gone !== null });
  }

  connect() {
    if (this.idle) return void (this.parked = true);
    this.stopped = false;
    if (this.socket || this.state.gone !== null) return;
    this.cancelRetry();
    this.set({ status: "connecting" });
    const s: RoomSocket = this.o.connect(this.roomId, {
      open: () => s === this.socket && this.opened(),
      message: (f) => s === this.socket && this.received(f),
      closed: (code, reason) => s === this.socket && this.closed(code, reason),
    });
    this.socket = s;
  }

  /** Close the room (it stays closed until connect()). */
  disconnect() {
    this.stopped = true;
    this.cancelRetry();
    this.stopSaveTimers();
    this.drop();
    this.set({ status: this.state.gone !== null ? "gone" : "offline" });
  }

  /** No view holds the room: it is in its release grace, or held until its changes are saved. */
  private unheld = false;

  /** A connect was skipped while unheld: the room joins when a view holds it again. */
  private parked = false;

  /** Unheld with nothing to save: an open socket stays, but no new one starts (a retry, a nudge, a shown tab). */
  private get idle(): boolean {
    return this.unheld && !this.unconfirmed;
  }

  /** Whether a view holds the room. Held again after a skipped connect, it joins at once. */
  setHeld(held: boolean) {
    this.unheld = !held;
    if (!held || !this.parked) return;
    this.parked = false;
    if (!this.stopped) this.connect();
  }

  /** The page was shown or hidden: a hidden page lets its room go after IDLE_HIDDEN_MS, a shown one rejoins. */
  setVisible(visible: boolean) {
    if (this.idleTimer) this.clear(this.idleTimer);
    this.idleTimer = null;
    if (visible) {
      if (!this.socket && this.state.gone === null) this.connect();
      return;
    }
    this.idleTimer = this.wait(IDLE_HIDDEN_MS, () => {
      this.idleTimer = null;
      void this.release();
    });
  }

  /** Let the room go: first wait (at most `timeoutMs`) until the room confirmed this window's edits. Coming back
   *  resyncs before editing. */
  async release(timeoutMs = BOUND_MS) {
    if (this.open && this.unconfirmed) await this.settled(timeoutMs);
    if (this.stopped) return;
    const synced = this.state.synced;
    this.disconnect();
    this.set({ resyncing: synced });
  }

  /** Resolves once nothing is unconfirmed, the socket closed, or `timeoutMs` passed; true when saved. */
  settled(timeoutMs: number): Promise<boolean> {
    if (!this.unconfirmed) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => (off(), this.clear(timer), resolve(!this.unconfirmed));
      const off = this.onState((s) => (!this.unconfirmed || s.status !== "live") && done());
      const timer = this.wait(timeoutMs, done);
    });
  }

  /** After a new sign-in (4401) or by hand: forget a stop and join again. */
  retry() {
    if (this.state.gone === 4403 || this.state.gone === 4404) return;
    this.lock({ gone: null, attempt: 0 });
    this.stopped = false;
    if (!this.socket) this.connect();
  }

  /** The network is back (window `online`) or the window came back: try now instead of waiting. */
  nudge() {
    if (this.stopped || this.socket || this.state.gone !== null) return;
    this.connect();
  }

  /** Changes this window made that the server hasn't confirmed stored (deletions included), or that its disk copy
   *  holds unconfirmed since an earlier visit. */
  get unconfirmed(): boolean {
    return this.owed.length > 0;
  }

  private away: Record<string, unknown> | null = null;

  /** The window is going (pagehide): others stop seeing this person now, not when the room times them out. */
  leave() {
    const mine = this.awareness.getLocalState();
    if (!mine) return;
    this.away = mine;
    this.awareness.setLocalState(null);
  }

  private flushedAt = -1;

  /** The window is going or hidden: one last send, on the open socket, of everything not confirmed yet as one
   *  message (a server that dropped one gets another chance). Never twice for the same changes; the disk copy stays
   *  the guarantee. */
  flush() {
    if (!this.unconfirmed || this.state.status !== "live" || this.flushedAt === this.owedVersion) return;
    this.flushedAt = this.owedVersion;
    this.resend(true);
  }

  /** Back from the back-forward cache: present again. */
  back() {
    if (this.away && !this.stopped) this.awareness.setLocalState(this.away);
    this.away = null;
  }

  destroy() {
    this.disconnect();
    if (this.idleTimer) this.clear(this.idleTimer);
    this.doc.off("update", this.onDocUpdate);
    this.awareness.off("update", this.onAwareness);
    this.awareness.destroy();
    this.fns.clear();
  }

  // The protocol

  private send(build: (e: encoding.Encoder) => void) {
    if (!this.open || !this.socket) return false;
    const e = encoding.createEncoder();
    build(e);
    this.socket.send(encoding.toUint8Array(e));
    return true;
  }

  private opened() {
    this.open = true;
    this.greeted = false;
    // Each socket's greeting says again whether the page is past 75 % (a page that shrank says nothing).
    if (this.state.full) this.set({ full: undefined });
    this.handshake = { answered: false, received: false };
    // A new socket numbers its messages from 1: whatever the last one carried goes again on this one.
    this.counting = "unknown";
    this.sentMsgs = this.storedMsgs = 0;
    for (const o of this.owed) o.msg = null;
    // A 4409 whose level couldn't be read yet: try again now that the server answers.
    if (this.hold) this.reread();
    this.send((e) => {
      encoding.writeVarUint(e, MSG_SYNC);
      sync.writeSyncStep1(e, this.doc);
    });
    this.reannounce();
  }

  /** Our presence with a clock the room takes: closing the last socket removed our state under clock + 1 (the
   * room bumps it), so a plain re-send, or + 1, is ignored as old until the next renewal (~15 s). */
  private reannounce() {
    const mine = this.awareness.getLocalState();
    const meta = this.awareness.meta.get(this.doc.clientID);
    if (mine === null) return;
    if (meta) this.awareness.meta.set(this.doc.clientID, { ...meta, clock: meta.clock + 1 });
    this.awareness.setLocalState(mine);
  }

  /** The socket's first frame came (an epoch greeting, or anything from an older server): document updates go now. */
  private greeted = false;
  private epoch: string | null = null;
  /** The epoch the room last greeted with (after a REPLACED: the document the page holds now). */
  roomEpoch: string | null = null;

  private received(frame: Uint8Array) {
    const d = decoding.createDecoder(frame);
    const type = decoding.readVarUint(d);
    const first = !this.greeted;
    this.greeted = true;
    if (first && type !== MSG_EPOCH && this.o.expectEpoch) return (this.drop(), this.shut(NO_GREETING));
    if (type === MSG_EPOCH) return first ? this.greeting(decoding.readUint8Array(d, 16)) : undefined;
    if (type === MSG_SYNC) return this.receivedSync(d);
    if (type === MSG_STORED) return this.storedCount(decoding.readVarUint8Array(d));
    if (type === MSG_FULL) return this.fullness(decoding.readVarUint8Array(d));
    if (type === MSG_DURABLE) return this.durable(decoding.readVarUint8Array(d));
    if (type === MSG_AWARENESS) return applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(d), this);
    if (type === MSG_QUERY_AWARENESS) return this.sendAwareness([...this.awareness.getStates().keys()]);
    if (type === MSG_AUTH && decoding.readVarUint(d) === 0) this.serverSaysReadOnly();
  }

  /** Another document under this page id: shut at once, before its sync, with nothing sent (liveDoc offers the text). */
  private greeting(bytes: Uint8Array) {
    const epoch = uuidOf(bytes);
    const mine = this.epoch ?? this.o.epoch ?? null;
    this.roomEpoch = epoch;
    if (mine && mine !== epoch) return (this.drop(), this.shut(REPLACED));
    this.epoch = epoch;
    this.o.onEpoch?.(epoch);
  }

  private receivedSync(d: decoding.Decoder) {
    const theirs = this.learn(decoding.clone(d));
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, MSG_SYNC);
    // The room's step 1 before any count greeting: a server that never confirms what it stores.
    if (theirs && this.counting === "unknown") this.counting = "no";
    const kind = this.state.readOnly ? this.readOnlySync(d, e) : sync.readSyncMessage(d, e, this.doc, this);
    // Our step 2 (the answer to its step 1) is an update message: numbered like any.
    if (encoding.length(e) > 1 && this.socket) {
      this.socket.send(encoding.toUint8Array(e));
      if (kind === sync.messageYjsSyncStep1) this.sentMsgs++;
    }
    if (theirs && !this.state.readOnly) this.answered(theirs);
    // Live once both halves ran: we have the room's state, and it has ours (our reply to its step 1).
    if (kind === sync.messageYjsSyncStep1) this.handshake.answered = true;
    if (kind === sync.messageYjsSyncStep2) this.firstStep2();
    if (this.handshake.answered && this.handshake.received && this.state.status !== "live") this.wentLive();
    this.checkSaved();
  }

  /** The server's answer to our step 1. */
  private firstStep2() {
    this.handshake.received = true;
  }

  private wentLive() {
    this.set({ status: "live", synced: true, unsent: false, attempt: 0, resyncing: false, busy: false });
    if (this.state.readOnly) return;
    this.resend();
    if (this.unconfirmed && this.counting === "yes") {
      this.lastDone = this.confirmed;
      this.armBound();
    }
    this.checkSaved();
  }

  /** Owed changes no message on this socket carried yet (`all`: every owed one) go as one update message. The word
   *  doesn't move: only the server's count moves it toward Saved. */
  private resend(all = false) {
    if (!this.open || !this.greeted || this.state.readOnly || !this.diskReady) return;
    const due = all ? this.owed : this.owed.filter((o) => o.msg === null);
    if (!due.length) return;
    const parts = due.map((o) => (o.update === KEPT ? Y.encodeStateAsUpdate(this.doc, this.keptVector!) : o.update));
    const n = this.sendUpdate((parts.length === 1 ? parts[0] : Y.mergeUpdates(parts))!);
    if (n) due.forEach((o) => (o.msg = n));
  }

  /** One update message on this socket: its number, 0 when it couldn't go. */
  private sendUpdate(update: Uint8Array): number {
    const sent = this.send((e) => {
      encoding.writeVarUint(e, MSG_SYNC);
      sync.writeUpdate(e, update);
    });
    return sent ? ++this.sentMsgs : 0;
  }

  /** What the room's store holds (MSG_DURABLE): kept for the record of unconfirmed changes, never "saved". */
  private durable(body: Uint8Array) {
    this.stored ??= new Map();
    merge(this.stored, Y.decodeStateVector(body));
  }

  /** The server stored this socket's first `n` update messages (its greeting, n = 0, says it counts). */
  private storedCount(body: Uint8Array) {
    this.counting = "yes";
    const n = Math.min(decoding.readVarUint(decoding.createDecoder(body)), this.sentMsgs);
    if (n <= this.storedMsgs) return;
    this.storedMsgs = n;
    const done = this.owed.filter((o) => o.msg !== null && o.msg <= n);
    this.owed = this.owed.filter((o) => o.msg === null || o.msg > n);
    this.confirmed += done.length;
    done.forEach((o) => this.noteStored(o.update === KEPT ? Y.encodeStateAsUpdate(this.doc, this.keptVector!) : o.update));
    this.checkSaved();
  }

  private fullness(body: Uint8Array) {
    const d = decoding.createDecoder(body);
    const bytes = decoding.readVarUint(d);
    const limit = decoding.readVarUint(d);
    if (limit > 0) this.set({ full: { bytes, limit } });
  }

  private noteStored(update: Uint8Array) {
    merge(this.confirmedSV, endClocks(update));
    const ds = deletesOnly(update);
    this.confirmedDS = this.confirmedDS ? Y.mergeUpdates([this.confirmedDS, ds]) : ds;
  }

  /** Read-only: take the room's state, but answer its step 1 with nothing (a kept copy or a refused part is never sent). */
  private readOnlySync(d: decoding.Decoder, e: encoding.Encoder): number {
    const kind = decoding.readVarUint(d);
    if (kind !== sync.messageYjsSyncStep1) {
      Y.applyUpdate(this.doc, decoding.readVarUint8Array(d), this);
      return kind;
    }
    decoding.readVarUint8Array(d);
    encoding.writeVarUint(e, sync.messageYjsSyncStep2);
    encoding.writeVarUint8Array(e, Y.encodeStateAsUpdate(new Y.Doc()));
    return kind;
  }

  /** What a sync frame says the room holds: its step 1 is its whole vector; a step 2 or update, at least its ends. */
  private learn(peek: decoding.Decoder): Vector | null {
    const kind = decoding.readVarUint(peek);
    const body = decoding.readVarUint8Array(peek);
    if (kind === sync.messageYjsSyncStep1) return (this.serverSV = Y.decodeStateVector(body));
    if (this.serverSV) merge(this.serverSV, endClocks(body));
    this.hear(body, kind === sync.messageYjsSyncStep2);
    return null;
  }

  // Saved: the server's count of stored messages says so; a server that never counts never says it

  /** Bumped on every owed change (a flush goes once per set of changes). */
  private owedVersion = 0;

  /** This window changed the doc (or its disk copy owes changes): unsaved until a stored message carried it. */
  private owe(update: Uint8Array | typeof KEPT, msg: number | null) {
    const first = this.owed.length === 0;
    this.owed.push({ update, msg });
    this.owedVersion++;
    if (this.owed.length > OWED_MAX) this.compact();
    if (!first) return;
    this.lastDone = this.confirmed;
    this.set({ saving: this.counting === "no" ? "unknown" : "pending" });
    if (this.open && this.counting !== "no") this.armBound();
  }

  /** Many small changes become one (carried by the highest message number, or by none if one wasn't sent yet). */
  private compact() {
    const kept = this.owed.filter((o) => o.update === KEPT);
    const rest = this.owed.filter((o) => o.update !== KEPT);
    const msgs = rest.map((o) => o.msg);
    const msg = msgs.includes(null) ? null : Math.max(...(msgs as number[]));
    this.owed = [...kept, { update: Y.mergeUpdates(rest.map((o) => o.update as Uint8Array)), msg }];
  }

  private checkSaved() {
    if (!this.owed.length) {
      if (this.state.saving === undefined || this.state.saving === null || this.state.saving === "saved") return;
      this.stopSaveTimers();
      this.resynced = false;
      return this.set({ saving: "saved" });
    }
    if (this.counting === "no") return void (this.stopSaveTimers(), this.set({ saving: "unknown" }));
    if (this.confirmed > this.lastDone) this.progressed(this.confirmed);
  }

  /** The server stored some owed changes: Saving again (after a resync or a give-up), and a fresh 5 s. */
  private progressed(done: number) {
    this.lastDone = done;
    if (this.state.saving !== "pending") this.set({ saving: "pending" });
    if (this.open) this.armBound();
  }

  private armBound() {
    if (this.boundTimer) this.clear(this.boundTimer);
    this.boundTimer = this.wait(BOUND_MS, () => ((this.boundTimer = null), this.overdue()));
  }

  /** 5 s connected without progress: one reconnect with a full resync; no progress after it either, not saved. */
  private overdue() {
    if (!this.open || !this.unconfirmed || this.counting === "no") return;
    this.stopSaveTimers();
    if (this.resynced) return this.set({ saving: "lost" });
    this.resynced = true;
    this.set({ saving: "behind" });
    this.drop();
    this.connect();
  }

  private stopSaveTimers() {
    if (this.boundTimer) this.clear(this.boundTimer);
    this.boundTimer = null;
  }

  private closed(code: number, _reason: string) {
    const opened = this.open;
    this.socket = null;
    this.open = false;
    this.stopSaveTimers();
    this.forgetOthers();
    if (TERMINAL_CODES.has(code)) return this.shut(code);
    if (code === LEVEL_CHANGED) return this.levelChanged();
    if (code === REFUSED_UPDATE || code === INVALID_UPDATE) return this.refusedUpdate(code, _reason);
    if (code === PAGE_FULL) return this.refusedUpdate(code, "docs_page_full", false);
    if (code === TOO_MANY && _reason === UPDATE_REFUSED) return this.later(REFUSED_RETRY_MS);
    if (code === TOO_MANY) return this.tooMany();
    this.set({ status: "offline", resyncing: false });
    if (this.stopped) return;
    if (!opened && this.o.probe) return this.probe();
    this.scheduleRetry();
  }

  private serverSaysReadOnly() {
    this.serverRO = true;
    this.lock();
  }

  /** Shut for good (or until a new sign-in): read-only at once, no more attempts. */
  private shut(code: number, asked = false) {
    this.cancelRetry();
    this.stopSaveTimers();
    this.lock({ status: "gone", gone: code, goneAsked: asked });
  }

  /** 4409: read-only before anything else, then the level is re-read and the room rejoined at it. */
  private levelChanged() {
    this.hold = true;
    this.serverRO = false;
    this.lock({ status: "offline", resyncing: false });
    const rejoin = () => !this.stopped && !this.socket && this.state.gone === null && this.connect();
    void this.reread().then(rejoin);
  }

  /** The level, read again: the hold ends with an answer (no reader: with the rejoin); a failure keeps it. */
  private reread(): Promise<void> {
    return Promise.resolve(this.o.onLevelChanged?.()).then(
      (ro) => {
        this.hold = false;
        this.setReadOnly(typeof ro === "boolean" ? ro : this.levelRO);
      },
      () => {},
    );
  }

  /** A socket that never opened: refusal (REST says 401/403/404) shuts the room; anything else backs off. */
  private probe() {
    void this.o.probe!().then(
      (code) => {
        if (this.stopped || this.socket || this.state.gone !== null) return;
        if (code !== null && TERMINAL_CODES.has(code)) return this.shut(code, true);
        this.scheduleRetry();
      },
      () => !this.stopped && !this.socket && this.scheduleRetry(),
    );
  }

  /** 4429: offline with the reason, edits kept here; never a retry at once, a long backoff instead. */
  private tooMany() {
    this.set({ busy: true });
    this.later(BUSY_RETRY_MS);
  }

  /** Offline, then a retry on `ladder` (refusals start it higher); never at once. */
  private later(ladder: readonly number[]) {
    const n = this.state.attempt + this.refusals;
    this.set({ status: "offline", resyncing: false, attempt: this.state.attempt + 1 });
    if (this.stopped) return;
    const ms = ladder[Math.min(n, ladder.length - 1)];
    this.retryTimer = this.wait(ms! + Math.round(this.random() * ms! * 0.25), () => {
      this.retryTimer = null;
      if (!this.stopped) this.connect();
    });
  }

  /** 1008/1007/4413: the room will never store what it refused, so this doc sends nothing more (read-only, "Not
   *  saved", its text to copy); it rejoins to show others' edits, each refusal but a full page climbing the ladder. */
  private refusedUpdate(code: number, reason: string, strike = true) {
    if (strike) this.refusals++;
    this.refusedWhy = reason || (code === INVALID_UPDATE ? "invalid message" : "room_update_unsupported");
    this.lock({ status: "offline", resyncing: false, refused: this.refusedWhy, ...(this.unconfirmed ? { saving: "lost" as const } : {}) });
    if (!this.stopped) this.scheduleRetry();
  }

  private scheduleRetry() {
    const n = this.state.attempt + this.refusals;
    const ms = RETRY_MS[Math.min(n, RETRY_MS.length - 1)];
    this.set({ attempt: n + 1 });
    this.retryTimer = this.wait(ms! + Math.round(this.random() * ms! * 0.25), () => {
      this.retryTimer = null;
      if (!this.stopped) this.connect();
    });
  }

  private cancelRetry() {
    if (this.retryTimer) this.clear(this.retryTimer);
    this.retryTimer = null;
  }

  private drop() {
    const s = this.socket;
    this.socket = null;
    this.open = false;
    s?.close();
    this.forgetOthers();
  }

  /** Others' cursors go when the room does (they come back with the next sync). */
  private forgetOthers() {
    const others = [...this.awareness.getStates().keys()].filter((c) => c !== this.doc.clientID);
    if (others.length) removeAwarenessStates(this.awareness, others, this);
  }

  private sendAwareness(clients: number[]) {
    this.send((e) => {
      encoding.writeVarUint(e, MSG_AWARENESS);
      encoding.writeVarUint8Array(e, encodeAwarenessUpdate(this.awareness, clients));
    });
  }

  /** Updates from these origins are the room's state read back from disk, not this window's writes. */
  private readonly disk = new Set<unknown>();

  /** `origin` applies stored state (the disk copy): sent like any update, never counted as this window's. */
  fromDisk(origin: unknown) {
    this.disk.add(origin);
  }

  private onDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this) return;
    // A read-only room drops document updates: keep them local (they never leave this window).
    if (this.state.readOnly) return;
    // Before the room's greeting says which document it serves, nothing goes (the resend after the join carries it).
    const n = this.greeted ? this.sendUpdate(update) : 0;
    if (!n) this.set({ unsent: true });
    // A deletion moves no state vector: every change is owed by its message, whatever it holds.
    if (!this.disk.has(origin)) this.owe(update, n || null);
  };

  /** Our reply to the room's step 1 carried what it lacked (offline edits): the room confirms it like any change,
   * and the level is read again, since a room whose level for us dropped meanwhile drops them without a word. */
  private answered(theirs: Vector) {
    const ours = vectorOf(this.doc);
    const first = !this.joined;
    this.joined = true;
    if (covers(theirs, ours)) return;
    if (first) this.sentOnJoin = true;
    if (this.o.onLevelChanged) void this.reread();
  }

  private onAwareness = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin === this) return;
    this.sendAwareness([...added, ...updated, ...removed]);
  };
}

/** An owed change: its update (KEPT: what the disk copy holds beyond its kept record) and the message carrying it. */
interface Owed {
  update: Uint8Array | typeof KEPT;
  msg: number | null;
}
const KEPT = "kept" as const;
/** Owed changes kept one by one up to this many, then merged into one. */
const OWED_MAX = 64;


/** 16 bytes as a uuid string (8-4-4-4-12, lower case). */
export function uuidOf(b: Uint8Array): string {
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
