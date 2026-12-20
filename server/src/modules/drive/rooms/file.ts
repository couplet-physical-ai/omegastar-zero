/**
 * One open file's room beside the room engine. It holds the server's peer in it (Folio's authority for Word files),
 * the reserved `omz` map every client reads and the mark of changes not in the file yet. It runs the snapshots
 * that write them into the file as new versions and elects the editor that fills a new slide or PDF room. When the file
 * changed outside the room, the live changes are kept as a copy file, then the room re-seeds.
 *
 * The `omz` map (written by the server unless noted):
 * - `epoch` (uuid): the document the room holds; `kind`: docx, xlsx, csv, pptx or pdf;
 *   `snapshot`: "server" (the server writes every room into its file).
 * - `etag`: the file version the room's next snapshot replaces (If-Match), after every snapshot.
 * - `dirty`: the room holds changes the file lacks; `savedAt`, `savedBy`: the last snapshot.
 * - `seeded`: the room was filled from the seed. Word and spreadsheet rooms are filled by the server and say true
 *   from the start. A slide or PDF room is filled by its `leader`, which then writes true (the frame's `seeded()`).
 * - `leader` (awareness client id, or null): the editor elected to fill a slide or PDF room; null once it is filled.
 * - `seed` ({ client id: clock }): what the server's seeding write of a spreadsheet room added, written once with it.
 *   A client whose doc holds only that, undeleted, holds exactly the workbook the room's base parses to.
 * - `seedSha256` (hex): the SHA-256 of the bytes that write was parsed from, the room's `live/base`. Written with `seed`.
 *   A client may skip applying the room only over a parse of exactly those bytes.
 * - `kept` ({ id, name }, or null): the copy file of the room's unsaved content, made when the file changed
 *   outside the room. The room then started over; this room is the new one. The next snapshot clears it.
 *
 * Snapshots of one file never overlap. They run one at a time under the file's lock (`FileHost.exclusive`),
 * across the room's re-openings, and the export itself runs in the blocking pool (`export.ts`).
 */

import { createHash } from "node:crypto";
import * as Y from "yjs";

import { type AppState, OmzError, logger } from "../../../core/index.ts";
import { type Author, SERVER_ORIGIN } from "../../../lib/live/room.ts";
import { FROM_ROOM, ServerPeer } from "../../../lib/live/peer.ts";
import { asPerson, type Backend, sameEtag } from "../backend.ts";
import { nameOf } from "../context.ts";
import type { DriveItem } from "../model.ts";
import { type Base, DOCX_JOURNAL, type LiveKind, exportFile, seededBy } from "./export.ts";
import type { DriveStore, LiveFile } from "./store.ts";

const log = logger("omz_drive::rooms");

/** The reserved map of a file's room. */
export const OMZ_MAP = "omz";
/** The Yjs client id of the server's writes in rooms the server does not sequence. */
export const SERVER_CLIENT = 0x6f6d7a;
/** A room's first snapshot after a change waits for this much quiet. */
export const IDLE_SNAPSHOT = 30_000; // ms
/** ...and one is taken at least this often while people keep editing. */
export const MAX_SNAPSHOT_GAP = 3 * 60_000; // ms
/** The snapshot timing in use (tests shorten it). */
export const timing = { idle: IDLE_SNAPSHOT, gap: MAX_SNAPSHOT_GAP };
/** The origin of the server's seeding writes (they are the file, not a change to it). */
const SEEDING = Symbol("seeding");
/** The origin of the server's own `omz` writes. */
const OMZ = Symbol("omz");

/** What a save gave: the new version, or the copy the live changes were kept in when the file had moved on. */
export interface SaveResult {
  saved: boolean;
  item: DriveItem | null;
  copy: DriveItem | null;
}

/** The copy file a room's unsaved content was kept in. */
export interface Kept {
  id: string;
  name: string;
}

/** What a room needs from the module around it. */
export interface FileHost {
  state: AppState;
  store: DriveStore;
  backend(): Promise<Backend>;
  /** People with an edit-level socket in the room now. */
  editors(): Set<string>;
  /**
   * The file changed outside the room: the room ends (its unsaved content, as stored at the end, is kept as a copy
   * file for `person`) and re-seeds from the file. Answers the copy, if one was made.
   */
  reseed(room: FileRoom, person: string): Promise<DriveItem | null>;
  /** Runs `f` under the file's snapshot lock: one snapshot of a file at a time, whichever room instance runs it. */
  exclusive<T>(f: () => Promise<T>): Promise<T>;
  /** A snapshot went into the file: new rooms stop naming the copy the last re-seed kept. */
  keptDone(): void;
  /**
   * The server's copy stopped following the room, which failed for longer than the copy waits.
   * The room is handed back, so the next opener builds a fresh copy from what was stored.
   */
  lost(room: FileRoom, why: string): Promise<void>;
}

// Folio's authority on the server's copy of a Word room.
interface Authority {
  readonly headRev: number;
  stop(): void;
}

/** A file's open room: its server peer and its marks. */
export class FileRoom {
  readonly id: string;
  /** Sockets and requests holding the room open. */
  claims = 0;
  /** The room stopped (closed, or re-seeding). */
  closed = false;
  file: LiveFile;
  private authority: Authority | null = null;
  /**
   * Content changes counted on the server's copy, and how many of them the file has. A deletion moves no Yjs clock,
   * so changes are counted rather than read from state vectors.
   */
  private changes = 0;
  private saved = 0;
  private headRev = 0;
  private firstDirty: number | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<SaveResult> | null = null;
  /** Writes to the room's row, in order (a mark must never land after the save that cleared it). */
  private rowWrites: Promise<unknown> = Promise.resolve();
  /** The re-seed a save that found the file changed started, and the copy it keeps. */
  reseeding: Promise<DriveItem | null> | null = null;
  /** The person snapshots run as when no editor is in the room. */
  lastEditor: string | null;
  /** The people whose changes the file lacks, each with the count of the last change they made (a save up to it covers them). */
  private readonly unsavedBy = new Map<string, number>();
  /** Who wrote the room's last change from a peer (a Word room's change is the authority's answer to it). */
  private lastWriters: string[] = [];
  /** Who changed the file outside the room, when known: their own upload is not what the room's copy keeps for them. */
  private changedBy: string | null = null;
  private leader: number | null = null;
  /** The room holds the file: filled by the server, or by its leader, which then set `seeded`. */
  private filled = false;
  /** Every etag the room was built on or saved as: a read that still shows one of them is older than the room. */
  private readonly ownEtags = new Set<string>();
  /** The server's copy as it stood when the room stopped: every change in it was counted. */
  private counted: Y.Snapshot | null = null;

  private constructor(
    private readonly host: FileHost,
    readonly peer: ServerPeer<DriveStore>,
    file: LiveFile,
  ) {
    this.id = file.item_id;
    this.file = file;
    this.lastEditor = file.saved_by;
    this.ownEtags.add(bare(file.seed_etag));
    this.ownEtags.add(bare(file.base_etag));
  }

  /** The room's kind. */
  get kind(): LiveKind {
    return this.file.kind;
  }

  private get omz(): Y.Map<unknown> {
    return this.peer.doc.getMap(OMZ_MAP);
  }

  /**
   * Joins the room of `file` as the server: seeds it when it is new (a spreadsheet's shared workbook), starts
   * the authority of a Word room, and writes the `omz` map. `base` parses the seed, only when the room needs it.
   */
  static async open(
    host: FileHost,
    file: LiveFile,
    base: () => Promise<Base>,
    room: Parameters<typeof ServerPeer.join<DriveStore>>[0],
    kept: Kept | null = null,
  ): Promise<FileRoom> {
    const author: Author = { person: null, api_key: null, via_agent: false };
    let self: FileRoom | null = null;
    const peer = await ServerPeer.join(room, {
      author,
      clientId: SERVER_CLIENT,
      onError: (e) => log.warn("the server's copy of a live file failed", { item: file.item_id, error: errorText(e) }),
      onEnd: (why) => {
        if (why !== "left" && self !== null && !self.closed) {
          const lost = self;
          void host.lost(lost, why).catch((e: unknown) => log.warn("handing back a live file's room failed", { item: lost.id, error: errorText(e) }));
        }
      },
    });
    const r = new FileRoom(host, peer, file);
    self = r;
    try {
      await r.start(base, kept);
    } catch (e) {
      await r.stop();
      throw e;
    }
    return r;
  }

  private async start(parse: () => Promise<Base>, kept: Kept | null): Promise<void> {
    const doc = this.peer.doc;
    const omz = this.omz;
    const blank = (): boolean => omz.get("seeded") !== true && [...doc.share.keys()].every((k) => k === OMZ_MAP);
    // A Word room's authority needs the seed parsed; a spreadsheet room needs it only while nobody filled it.
    const needed = this.kind === "docx" || (seededBy(this.kind) === "server" && blank());
    const base: Base = needed ? await parse() : { kind: "none" };
    let seed: Record<string, number> | null = null;
    let seedSha256: string | null = null;
    if (base.kind === "update" && blank()) {
      // A new spreadsheet room: the shared workbook, written once by the server.
      const before = Y.decodeStateVector(Y.encodeStateVector(doc));
      Y.applyUpdate(doc, base.update, SEEDING);
      seed = {};
      for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(doc))) {
        if (client !== SERVER_CLIENT && clock !== (before.get(client) ?? 0)) seed[String(client)] = clock;
      }
      seedSha256 = createHash("sha256").update(this.file.seed).digest("hex");
    }
    if (base.kind === "docx") {
      const { serveCanonicalYjsRoom } = await import("@stll/folio-core/controller/canonicalYjsRoom");
      const served = serveCanonicalYjsRoom({
        doc,
        snapshot: base.base.snapshot,
        document: base.base.document as Parameters<typeof serveCanonicalYjsRoom>[0]["document"],
        onError: (e) => log.warn("a live Word file's room refused an entry", { item: this.id, reason: e.reason }),
      });
      if (served.isErr()) {
        throw OmzError.domain(500, "drive_live_broken", `this file's live room does not open: ${served.error.message}`, "Open the file again; if it keeps failing, the server log has the cause.");
      }
      this.authority = served.value;
      this.headRev = served.value.headRev;
    }
    this.filled = seededBy(this.kind) === "server" || omz.get("seeded") === true;
    if (this.file.dirty) {
      // Changes left from before: the room counts as changed until a snapshot covers it.
      this.changes = 1;
      this.firstDirty = Date.now();
    }
    doc.on("afterTransaction", this.onTransaction);
    this.writeOmz({
      epoch: this.file.epoch,
      kind: this.kind,
      snapshot: "server",
      etag: this.file.base_etag,
      dirty: this.file.dirty,
      savedAt: this.file.saved_at,
      savedBy: this.file.saved_by,
      leader: null,
      seeded: this.filled,
      // Written only when there is a copy and cleared only by a snapshot. A room opened again before the next save
      // must not write it empty over what the room already says.
      ...(kept === null ? {} : { kept: { id: kept.id, name: kept.name } }),
      ...(seed === null ? {} : { seed, seedSha256 }),
    });
    this.peer.awareness.on("change", this.onPresence);
    await this.peer.settled();
    if (this.file.dirty) {
      this.schedule();
    }
  }

  /** The room's document as one update (what a snapshot writes). */
  state(): Uint8Array {
    return Y.encodeStateAsUpdate(this.peer.doc);
  }

  /** The changes not in the file yet. */
  get dirty(): boolean {
    return this.changes > this.saved;
  }

  /** The awareness client id elected to seed and save, if any. */
  get leaderClient(): number | null {
    return this.leader;
  }

  // A transaction on the server's copy: a change to the document (not the `omz` map, the seed or the authority's
  // answers) marks the room dirty. What a slide or PDF room is filled with before its leader says `seeded`
  // is the file itself, not a change.
  private onTransaction = (txn: Y.Transaction): void => {
    if (this.closed || txn.origin === SEEDING || txn.origin === OMZ) {
      return;
    }
    const writers = this.writersOf(txn);
    if (writers.length > 0) {
      this.lastWriters = writers;
    }
    if (!this.filled) {
      if (this.omz.get("seeded") === true) {
        this.filled = true;
        this.leader = null;
        this.writeOmz({ leader: null });
      }
      return;
    }
    let content = false;
    if (this.authority !== null) {
      // Only a sequenced batch changes the document (an id lease appends to the journal too, at the same revision).
      const touched = [...txn.changed.keys()].some((t) => rootName(this.peer.doc, t) === DOCX_JOURNAL);
      const rev = this.authority.headRev;
      content = touched && rev > this.headRev;
      if (content) {
        this.headRev = rev;
      }
    } else {
      content = [...txn.changed.keys()].some((t) => rootName(this.peer.doc, t) !== OMZ_MAP);
    }
    if (!content) {
      return;
    }
    this.changes += 1;
    const by = writers.length > 0 ? writers : this.lastWriters.length > 0 ? this.lastWriters : [...this.host.editors()];
    for (const person of by) {
      this.unsavedBy.set(person, this.changes);
    }
    if (this.firstDirty === null) {
      this.firstDirty = Date.now();
      this.markDirty(true);
    }
    this.schedule();
  };

  // The editors whose Yjs clients wrote `txn` (taken from the room): each client's presence names its person.
  private writersOf(txn: Y.Transaction): string[] {
    if (txn.origin !== FROM_ROOM) {
      return [];
    }
    const states = this.peer.awareness.getStates();
    const editors = this.host.editors();
    const out: string[] = [];
    for (const [client, clock] of txn.afterState) {
      if (client === SERVER_CLIENT || clock <= (txn.beforeState.get(client) ?? 0)) {
        continue;
      }
      const id = (states.get(client) as { user?: { id?: unknown } } | undefined)?.user?.id;
      if (typeof id === "string" && editors.has(id) && !out.includes(id)) {
        out.push(id);
      }
    }
    return out;
  }

  /**
   * Whose copy the room's unsaved content becomes when the file changed outside the room. It is the editor
   * whose changes the file lacks (the latest first), other than the person who changed the file when someone else's
   * are there. Else it is an editor in the room other than them, else `fallback`.
   */
  keeper(fallback: string): string {
    const outside = this.changedBy;
    const unsaved = [...this.unsavedBy.entries()].toSorted((a, b) => b[1] - a[1]).map(([p]) => p);
    const theirs = unsaved.find((p) => p !== outside);
    if (theirs !== undefined) {
      return theirs;
    }
    if (unsaved.length > 0) {
      return unsaved[0] as string;
    }
    const present = [...this.host.editors()].filter((p) => p !== outside);
    if (this.lastEditor !== null && this.lastEditor !== outside && (present.length === 0 || present.includes(this.lastEditor))) {
      return this.lastEditor;
    }
    return present[0] ?? fallback;
  }

  /** The people whose changes the file lacks (they hear about the copy their changes went to). */
  unsavedEditors(): string[] {
    return [...this.unsavedBy.keys()];
  }

  /** Who changed the file outside the room, when known. */
  outsideChangeBy(): string | null {
    return this.changedBy;
  }

  private markDirty(dirty: boolean): void {
    if (this.file.dirty === dirty) {
      return;
    }
    this.file.dirty = dirty;
    this.writeOmz({ dirty });
    void this.row(() => this.host.store.setDirty(this.id, dirty)).catch((e: unknown) => {
      log.warn("marking a live file failed", { item: this.id, error: errorText(e) });
    });
  }

  private row<T>(write: () => Promise<T>): Promise<T> {
    const next = this.rowWrites.then(write, write);
    this.rowWrites = next.catch(() => {});
    return next;
  }

  private writeOmz(values: Record<string, unknown>): void {
    if (this.closed) {
      return;
    }
    this.peer.doc.transact(() => {
      for (const [k, v] of Object.entries(values)) {
        if (this.omz.get(k) !== v) {
          this.omz.set(k, v);
        }
      }
    }, OMZ);
  }

  // The next snapshot: after a quiet spell, or now when the room has been dirty for long.
  private schedule(): void {
    if (this.closed) {
      return;
    }
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
    }
    const since = this.firstDirty === null ? 0 : Date.now() - this.firstDirty;
    const wait = since >= timing.gap ? 0 : Math.min(timing.idle, timing.gap - since);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.due();
    }, wait);
    unref(this.idleTimer);
  }

  private async due(): Promise<void> {
    if (this.closed || !this.dirty) {
      return;
    }
    try {
      await this.snapshot(null);
    } catch (e) {
      log.warn("a live file's snapshot failed; the next change retries", { item: this.id, error: errorText(e) });
    }
  }

  /**
   * Who a snapshot runs as, so the new version names the person whose edit it saves (the engine records the account
   * that writes). It is the editor in the room whose change the file lacks (the latest first). Else it is `asked`
   * (who asked for the save), the last editor if in the room, any editor in it, else the last one.
   */
  private editor(asked: string | null): string | null {
    const now = this.host.editors();
    const unsaved = [...this.unsavedBy.entries()].toSorted((a, b) => b[1] - a[1]).find(([p]) => now.has(p));
    if (unsaved !== undefined) {
      return unsaved[0];
    }
    if (asked !== null) {
      return asked;
    }
    if (this.lastEditor !== null && now.has(this.lastEditor)) {
      return this.lastEditor;
    }
    const first = [...now][0];
    return first ?? this.lastEditor;
  }

  /**
   * Writes the room into the file as a new version. It is exported from the server's copy in the blocking pool
   * and saved with If-Match on the room's etag. It is saved as the editor whose change it saves (`person`,
   * who asked, when no such editor is in the room). Concurrent calls share one snapshot, and the file's lock keeps it
   * apart from any other snapshot of the file. A room not filled yet holds nothing to write.
   */
  async snapshot(person: string | null): Promise<SaveResult> {
    if (this.saving !== null) {
      return this.saving;
    }
    const run = async (): Promise<SaveResult> => {
      const who = this.editor(person);
      // A copy that stopped following the room may lack what the room holds: it is never written.
      if (who === null || this.closed || !this.filled || !this.peer.active) {
        return { saved: false, item: null, copy: null };
      }
      await this.peer.settled();
      const upTo = this.changes;
      const bytes = await exportFile(this.kind, this.file.seed, this.state(), this.file.name);
      return this.commit(bytes, upTo, who);
    };
    this.saving = this.host.exclusive(run).finally(() => {
      this.saving = null;
    });
    return this.saving;
  }

  /**
   * Writes `bytes` (the room exported after change `upTo`) into the file as `person`. A file that moved on keeps
   * both: the room ends, its content becomes a copy next to the file, and the room re-seeds from the file.
   */
  private async commit(bytes: Uint8Array, upTo: number, person: string): Promise<SaveResult> {
    const backend = await this.host.backend();
    let item: DriveItem;
    try {
      item = await backend.replaceContent(asPerson(person), this.id, bytes, this.file.base_etag);
    } catch (e) {
      if (e instanceof OmzError && e.code === "drive_changed") {
        // Keep both: the room ends and re-seeds, its content as stored at the end becomes a copy (not these bytes,
        // which miss what was typed while they were made). Not awaited: this may run inside the file's queue.
        this.reseeding ??= this.host.reseed(this, this.keeper(person));
        this.reseeding.catch((err: unknown) => {
          log.warn("re-seeding a live file failed", { item: this.id, error: errorText(err) });
        });
        return { saved: false, item: null, copy: null };
      }
      throw e;
    }
    this.saved = Math.max(this.saved, upTo);
    // The save went into the file: no outside change stands between the room and it.
    this.changedBy = null;
    for (const [who, last] of this.unsavedBy) {
      if (last <= upTo) {
        this.unsavedBy.delete(who);
      }
    }
    const dirty = this.dirty;
    const etag = item.etag ?? this.file.base_etag;
    this.ownEtags.add(bare(etag));
    const at = await this.row(() => this.host.store.saved(this.id, etag, person, dirty));
    this.file = { ...this.file, base_etag: etag, dirty, saved_at: at, saved_by: person };
    this.lastEditor = person;
    this.firstDirty = dirty ? Date.now() : null;
    this.host.keptDone();
    this.writeOmz({ etag, dirty, savedAt: at, savedBy: person, kept: null });
    if (dirty) {
      this.schedule();
    }
    return { saved: true, item, copy: null };
  }

  /**
   * The file's etag now, as a read by `person` saw it: a change the room did not make re-seeds the room.
   * `changedBy`: the person who made that change (an upload, a restored version), or null when the read only saw it.
   * The room's unsaved changes are saved, and kept as a copy, as their own editors, never as `changedBy`
   * while anyone else's are there.
   */
  noteEtag(etag: string | null, person: string, changedBy: string | null = person): void {
    if (this.closed || etag === null || sameEtag(etag, this.file.base_etag) || this.ownEtags.has(bare(etag))) {
      return;
    }
    if (changedBy !== null) {
      this.changedBy = changedBy;
    }
    if (this.saving !== null) {
      return;
    }
    void (async () => {
      if (this.dirty) {
        await this.snapshot(this.editor(null) ?? person);
        return;
      }
      // Keystrokes the room takes while it re-seeds are kept for their editor, never for who changed the file.
      this.reseeding ??= this.host.reseed(this, this.keeper(person));
      await this.reseeding;
    })().catch((e: unknown) => log.warn("a live file changed outside its room and re-seeding failed", { item: this.id, error: errorText(e) }));
  }

  // Presence changed: the leader of a room to fill is the editor whose presence came first among those present.
  private onPresence = (): void => {
    this.electLeader();
  };

  /**
   * Whether the room holds part of a fill nobody finished: no `seeded`, but writes of someone other than the server
   * (before `seeded`, editors write nothing but the fill).
   */
  partlyFilled(): boolean {
    if (this.filled) {
      return false;
    }
    return [...Y.decodeStateVector(Y.encodeStateVector(this.peer.doc)).keys()].some((client) => client !== SERVER_CLIENT);
  }

  /**
   * Elects the editor that fills a slide or PDF room again (an editor came or went, or a level changed). A leader
   * that left halfway through filling leaves a part the next one would fill again: the room starts over (1012).
   */
  electLeader(): void {
    if (this.closed || this.filled) {
      return;
    }
    const editors = this.host.editors();
    const states = this.peer.awareness.getStates();
    const eligible: number[] = [];
    for (const [client, st] of states) {
      const user = (st as { user?: { id?: unknown } }).user;
      if (typeof user?.id === "string" && editors.has(user.id)) {
        eligible.push(client);
      }
    }
    const keep = this.leader !== null && eligible.includes(this.leader);
    if (this.leader !== null && !keep && this.partlyFilled()) {
      const who = this.editor(null);
      if (who !== null) {
        this.leader = null;
        this.reseeding ??= this.host.reseed(this, who);
        this.reseeding.catch((e: unknown) => log.warn("restarting a half-filled live room failed", { item: this.id, error: errorText(e) }));
        return;
      }
    }
    const next = keep ? this.leader : (eligible.toSorted((a, b) => a - b)[0] ?? null);
    if (next !== this.leader || this.omz.get("leader") !== next) {
      this.leader = next;
      this.writeOmz({ leader: next });
    }
  }

  /** Last one out: a room with unsaved changes is saved, then the peer leaves. */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    if (this.dirty) {
      try {
        await this.snapshot(null);
      } catch (e) {
        log.warn("saving a live file as its last editor left failed; it stays marked", { item: this.id, error: errorText(e) });
      }
    }
    await this.stop();
  }

  /**
   * Whether `stored` (the room's document as stored after the room stopped) holds a change this room never counted.
   * Such a change is in no snapshot.
   */
  missed(stored: Y.Doc): boolean {
    return this.counted !== null && !Y.equalSnapshots(Y.snapshot(stored), this.counted);
  }

  /** Stops the server's peer (the room keeps what it stored), after the snapshot under way, if any, is done. */
  async stop(): Promise<void> {
    if (!this.closed) {
      this.counted = Y.snapshot(this.peer.doc);
    }
    this.closed = true;
    await this.saving?.catch(() => {});
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.peer.doc.off("afterTransaction", this.onTransaction);
    this.peer.awareness.off("change", this.onPresence);
    this.authority?.stop();
    this.authority = null;
    await this.peer.leave();
  }
}

// The name of the root type `t` belongs to.
// Yjs types every shared type as AbstractType<any>.
// oxlint-disable-next-line no-explicit-any
type Shared = Y.AbstractType<any>;

function rootName(doc: Y.Doc, t: Shared): string | null {
  let root: Shared = t;
  for (let up = root.parent; up !== null; up = root.parent) {
    root = up;
  }
  for (const [name, type] of doc.share) {
    if (type === root) {
      return name;
    }
  }
  return null;
}

/**
 * Keeps `bytes` as a new file next to file `id`, named for `person` ("Report (Ada's copy).docx"); in their own
 * drive when they may not add files to that folder. The file itself is left as it is.
 */
export async function keepCopy(state: AppState, backend: Backend, id: string, bytes: Uint8Array, person: string): Promise<DriveItem> {
  const who = asPerson(person);
  const item = await backend.item(who, id);
  const first = (await nameOf(state, person)).split(/\s+/u)[0] || "Someone";
  const dot = item.name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [item.name.slice(0, dot), item.name.slice(dot)] : [item.name, ""];
  const put = async (parent: string): Promise<DriveItem> => {
    for (let n = 1; ; n += 1) {
      const name = `${stem} (${first}'s copy${n === 1 ? "" : ` ${n}`})${ext}`;
      try {
        return await backend.put(who, parent, name, bytes, false);
      } catch (e) {
        if (n < 50 && e instanceof OmzError && e.code === "already_exists") {
          continue;
        }
        throw e;
      }
    }
  };
  if (item.parent_id !== null) {
    try {
      return await put(item.parent_id);
    } catch (e) {
      if (!(e instanceof OmzError) || !refusal(e)) {
        throw e;
      }
    }
  }
  const own = (await backend.identity(who)).personal_drive_id;
  if (own === null) {
    throw OmzError.notFound("drive");
  }
  return put((await backend.drive(who, own)).root_id);
}

function bare(etag: string): string {
  return etag.trim().replace(/^W\//u, "").replaceAll('"', "");
}

/** An engine answer that says the person may not do it there (not a failure). */
export function refusal(e: OmzError): boolean {
  const status = e.status();
  return status === 403 || status === 404;
}

function unref(timer: ReturnType<typeof setTimeout>): void {
  (timer as { unref?: () => void }).unref?.();
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export { SERVER_ORIGIN };
