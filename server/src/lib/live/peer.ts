/**
 * A peer of a room inside the server: a copy of the room's document and of its presence that follows
 * every update the room broadcasts. Its own changes go into the room as a peer's would (applied, stored
 * and broadcast, attributed to `author`). Modules run server-side logic on it that a library wrote for a peer, such as
 * a sequencing authority, an exporter, or a few reserved entries every client reads.
 */

import { setTimeout as sleep } from "node:timers/promises";

import * as decoding from "lib0/decoding";
import { Awareness, applyAwarenessUpdate } from "y-protocols/awareness";
import { readSyncMessage } from "y-protocols/sync";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";

import { OmzError, runBlocking } from "../../core/index.ts";
import type { Prescanned } from "./prescan.ts";
import { type Author, type DocState, type Frame, POOL, Pace, type Room, type RoomStore, nextPeerId } from "./room.ts";
import type { BroadcastReceiver } from "./sync.ts";
import { close } from "./ws.ts";

/** The origin of changes the copy took from the room (anything else changed on it goes to the room). */
export const FROM_ROOM: unique symbol = Symbol("from the room");

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
/**
 * The pauses (ms) between tries while the room reloads after a server error, or while the database is busy.
 * They add up to about 30 s; then the copy stops, and its owner hears `failed`.
 */
const RECOVER_BACKOFF_MS = [50, 100, 200, 400, 800, 1_600, 3_200, 5_000, 5_000, 5_000, 5_000, 5_000];

/**
 * The fixed client ids following each room: one copy per id and room at a time. KEEP (Yjs data safety): two copies
 * writing under one client id would make conflicting structs, so a second one is refused.
 */
const fixedIds = new WeakMap<object, Set<number>>();

/** Why the peer stopped following its room. */
export type PeerEnd = "left" | "kicked" | "closed" | "failed";

export interface ServerPeerOptions {
  /** Who the room's update log attributes the peer's changes to. */
  author: Author;
  /** The Yjs client id of the copy (a fixed one marks the server's own writes; default random). */
  clientId?: number;
  /** A change the copy made could not go into the room (it is logged by the caller; the peer stops). */
  onError?: (error: unknown) => void;
  /** The peer stopped following the room (not called for `leave()`). */
  onEnd?: (why: PeerEnd) => void;
}

/**
 * Puts the room's whole document (`st`) into the copy `doc`.
 * A large one is built in the blocking pool from the room's replica and applied in steps ([`applyInSteps`]).
 * Encoding and applying a 3.7 MB spreadsheet room at once held the event loop for hundreds of ms on every open.
 * The room may move on meanwhile: what it broadcasts reaches the copy afterwards, and Yjs ignores what it holds.
 */
async function fill<S extends RoomStore>(doc: Y.Doc, room: Room<S>, st: DocState): Promise<void> {
  if (!room.offloadsDoc()) {
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(st.doc()), FROM_ROOM);
    return;
  }
  if (!(await applyInSteps(doc, st.replica().updates, FROM_ROOM))) {
    // Rows that wait on missing content (never in a loaded room): the copy takes the document as it is now.
    Y.applyUpdate(doc, Y.encodeStateAsUpdate((await room.read()).doc()), FROM_ROOM);
  }
}

/**
 * Applies `rows` to `doc` with `origin` as small steps, one per turn of the event loop ([`Pace`]).
 * The steps are made in the blocking pool from a document the rows build there.
 * False (nothing applied): the rows wait on content they do not hold; the caller applies them itself.
 */
async function applyInSteps(doc: Y.Doc, rows: Uint8Array[], origin: unknown): Promise<boolean> {
  const pre = await runBlocking<Prescanned>(`${POOL}.prescan`, { rows, client: doc.clientID, spans: false });
  if (pre.chunks === null) {
    return false;
  }
  const pace = new Pace();
  for (const [i, chunk] of pre.chunks.entries()) {
    if (i > 0) {
      await pace.next();
    }
    Y.applyUpdate(doc, chunk, origin);
  }
  return true;
}

/** One server-side peer of one loaded room. */
export class ServerPeer<S extends RoomStore = RoomStore> {
  /** The copy of the room's document. */
  readonly doc: Y.Doc;
  /** The presence of the room's peers, as they announce it. */
  readonly awareness: Awareness;
  /** The peer id frames name as their origin. */
  readonly origin = nextPeerId();
  #rx: BroadcastReceiver<Frame> | null = null;
  #ended = false;
  /** Writes into the room, in order. */
  #writes: Promise<void> = Promise.resolve();
  #pending = 0;
  #idle: (() => void)[] = [];

  private constructor(
    readonly room: Room<S>,
    private readonly options: ServerPeerOptions,
  ) {
    this.doc = new Y.Doc();
    this.awareness = new Awareness(this.doc);
    this.awareness.setLocalState(null);
  }

  /** Joins `room` (loading it when needed) with the room's whole document in the copy. */
  static async join<S extends RoomStore>(room: Room<S>, options: ServerPeerOptions, signal?: AbortSignal): Promise<ServerPeer<S>> {
    const fixed = options.clientId;
    if (fixed !== undefined) {
      const held = fixedIds.get(room) ?? new Set<number>();
      fixedIds.set(room, held);
      if (held.has(fixed)) {
        throw new Error(`room ${room.id} already has a server copy with client id ${fixed}`);
      }
      held.add(fixed);
    }
    const peer = new ServerPeer(room, options);
    // Subscribe first: an update broadcast while the state is read arrives twice, which Yjs ignores.
    peer.#rx = room.join();
    try {
      await fill(peer.doc, room, await room.read(signal));
      if (options.clientId !== undefined) {
        // The fixed id is taken once the room's state is in. Loading what an earlier copy wrote under that id would
        // otherwise look to Yjs like another client using it, and it would give this copy a random id. The copy
        // holds every struct of the id the room has, so its writes go on from there.
        peer.doc.clientID = options.clientId;
      }
      const presence = room.awarenessMessage();
      if (presence !== null) {
        peer.#take(presence);
      }
    } catch (e) {
      peer.#rx.close();
      peer.#release();
      room.leave(peer.origin, new Set());
      throw e;
    }
    peer.doc.on("update", peer.#onLocal);
    void peer.#follow();
    return peer;
  }

  /** Whether the peer still follows its room. */
  get active(): boolean {
    return !this.#ended;
  }

  /** Resolves once every change made on the copy so far is in the room (or failed). */
  async settled(): Promise<void> {
    if (this.#pending === 0) {
      return;
    }
    await new Promise<void>((resolve) => this.#idle.push(resolve));
  }

  /** Stops following the room and leaves it, once the changes made so far are in. */
  async leave(): Promise<void> {
    if (this.#ended) {
      return;
    }
    await this.settled();
    this.#stop();
    this.room.leave(this.origin, new Set());
  }

  // A change made on the copy (not one taken from the room) goes into the room.
  #onLocal = (update: Uint8Array, origin: unknown): void => {
    if (origin === FROM_ROOM || this.#ended) {
      return;
    }
    this.#pending += 1;
    this.#writes = this.#writes
      .then(async () => {
        if (this.#ended) {
          return;
        }
        await this.#retrying(() => this.room.applyRemoteAs(this.origin, this.options.author, update));
      })
      .catch((e: unknown) => {
        this.options.onError?.(e);
        this.#end("failed");
      })
      .finally(() => {
        this.#pending -= 1;
        if (this.#pending === 0) {
          for (const resolve of this.#idle.splice(0)) {
            resolve();
          }
        }
      });
  };

  async #follow(): Promise<void> {
    const rx = this.#rx;
    if (rx === null) {
      return;
    }
    for (;;) {
      const r = await rx.recv();
      if (this.#ended) {
        return;
      }
      if (!r.ok) {
        if (r.error === "lagged") {
          await this.#resync();
          continue;
        }
        this.#end("closed");
        return;
      }
      const frame = r.value;
      if (frame.kind === "Kick") {
        if (frame.person === null && frame.spare !== this.origin) {
          if (frame.code === close.SERVER_ERROR && (await this.#resync())) {
            // The room keeps what it stored (or reloads it): the copy catches up and follows on.
            continue;
          }
          this.#end("kicked");
          return;
        }
        continue;
      }
      if (frame.kind === "Data" && (frame.origin !== this.origin || frame.echo)) {
        this.#take(frame.bytes);
      }
    }
  }

  // Missed broadcasts: whatever the room holds that the copy lacks. False when the copy stopped.
  async #resync(): Promise<boolean> {
    try {
      const st = await this.#retrying(() => this.room.read());
      Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(st.doc(), Y.encodeStateVector(this.doc)), FROM_ROOM);
      return true;
    } catch (e) {
      this.options.onError?.(e);
      this.#end("failed");
      return false;
    }
  }

  // Runs `f`, and again after a pause while the room reloads or the database is busy (bounded).
  async #retrying<T>(f: () => Promise<T>): Promise<T> {
    for (let n = 0; ; n += 1) {
      try {
        return await f();
      } catch (e) {
        const pause = RECOVER_BACKOFF_MS[n];
        if (pause === undefined || this.#ended || !passing(e)) {
          throw e;
        }
        await sleep(pause);
      }
    }
  }

  // One frame: one or more y-protocol messages; the copy takes updates and presence, nothing is answered.
  #take(bytes: Uint8Array): void {
    const d = decoding.createDecoder(bytes);
    try {
      while (decoding.hasContent(d)) {
        const type = decoding.readVarUint(d);
        if (type === MSG_SYNC) {
          readSyncMessage(d, encoding.createEncoder(), this.doc, FROM_ROOM);
        } else if (type === MSG_AWARENESS) {
          applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(d), FROM_ROOM);
        } else {
          return;
        }
      }
    } catch (e) {
      this.options.onError?.(e);
    }
  }

  #end(why: PeerEnd): void {
    if (this.#ended) {
      return;
    }
    this.#stop();
    this.room.leave(this.origin, new Set());
    this.options.onEnd?.(why);
  }

  // The fixed client id is free for the room's next copy.
  #release(): void {
    if (this.options.clientId !== undefined) {
      fixedIds.get(this.room)?.delete(this.options.clientId);
    }
  }

  #stop(): void {
    this.#release();
    this.#ended = true;
    this.doc.off("update", this.#onLocal);
    this.#rx?.close();
    this.#rx = null;
    this.awareness.destroy();
  }
}

// A refusal that passes: the room reloads after a server error, or the database is busy.
function passing(e: unknown): boolean {
  return e instanceof OmzError && (e.code === "room_recovering" || e.code === "db_busy");
}
