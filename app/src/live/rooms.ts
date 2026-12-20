// The open rooms' live documents, one per room per window: the Y.Doc, its disk copy (y-indexeddb, so it opens
// instantly and takes edits offline) and its room. A view takes one and gives it back; the last one out lets it go
// after a short grace, so StrictMode's double mount, a split view or a tab moving between panes reuse the same doc
// instead of resyncing. A room left with changes the server hasn't confirmed keeps its socket until they are (at
// most BOUND_MS), and says so if they weren't. Each module makes one set (createLiveRooms) with its own rules for
// what a copy holds; Docs pages and Drive files share the protocol, the disk records and this lifecycle.

import * as Y from "yjs";
import { DiskCopy as IndexeddbPersistence, clearDocument } from "./diskCopy";
import { LiveProvider, type LiveState } from "./provider";
import { BOUND_MS } from "./saved";
import type { SocketFactory } from "./socket";
import { onLeave, warnOnLeave } from "./leave";
import { dropEpoch, dropKept, dropSaved, fromB64, keptExists, listCopy, markSaved, readEpoch, readKept, readSaved, toB64, unlistCopy, writeEpoch, writeKept, type KeptRecord } from "./records";
import { NO_GREETING, REPLACED } from "./codes";

export const RELEASE_GRACE_MS = 5_000;
/** How long a room's state holds still before its records are written: typing writes them once per pause. */
export const RECORD_MS = 250;

export interface LiveDoc {
  /** The room's id (a page id in Docs). */
  pageId: string;
  doc: Y.Doc;
  provider: LiveProvider;
  /** Holds the page: the disk copy had content, or the room synced once (the editor takes over then). */
  synced(): boolean;
  /** Fires when `synced()` turns true, and on every provider state change. */
  onChange(fn: (s: LiveState) => void): () => void;
  release(): void;
  /** Edits a disk copy kept that this open can't send (no edit access now, 4403/4404): their text, to copy. */
  kept(): KeptText | null;
  /** This open sent edits a disk copy had kept (said once, quietly: the person didn't watch that merge). */
  keptSent(): boolean;
}

export interface KeptText {
  count: number;
  text: string;
  /** Why it wasn't sent, when that isn't the room line's own reason (the page's document was replaced). */
  why?: string;
}

interface Held {
  /** The person it was started for: never handed to another one (their disk copy, their unsent text). */
  owner: string;
  doc: Y.Doc;
  provider: LiveProvider;
  local: IndexeddbPersistence | null;
  localLoaded: boolean;
  users: number;
  timer: ReturnType<typeof setTimeout> | null;
  fns: Set<(s: LiveState) => void>;
  stopped?: boolean;
  /** Left with unconfirmed changes after BOUND_MS: the room is closed, the doc kept for this tab's lifetime. */
  gaveUp?: boolean;
  /** Ends a holdUntilSaved (the page was opened again). */
  unhold?: () => void;
  /** The record of unconfirmed edits this copy held when the page opened (null: none). */
  record: KeptRecord | null;
  /** The saved mark is written for this copy (it held nothing unconfirmed when last checked). */
  marked?: boolean;
  /** The kept record on disk (its vector; "" when unreadable), null when there is none. */
  keptOnDisk: string | null;
  /** Writes the records once the room's state held still for RECORD_MS. */
  recordTimer: ReturnType<typeof setTimeout> | null;
  kept: KeptText | null;
}

export interface AcquireOptions {
  connect: SocketFactory;
  /** 4409 from the room: re-read the level; resolves to "read-only now". */
  onLevelChanged?(): Promise<boolean | void> | void;
  /** A socket that never opened: what REST says (4401/4403/4404, or null for the network). */
  probe?(): Promise<number | null>;
  readOnly: boolean;
  /** Who is signed in: each person's disk copy is their own. */
  owner: string;
  /** No disk copy (tests, private windows). */
  noLocal?: boolean;
  /** The page's `doc_epoch` (GET /pages/{id}): a disk copy of another document is never loaded or sent. */
  epoch?: string | null;
}

const localName = (owner: string, pageId: string) => `omega-docs:${owner}:${pageId}`;

/** The disk copy goes once the page is read-only by level or shut (4403/4404): edits the room never took are
 * never kept past this tab, and a later open at that level starts from the room's state. */
const mustForget = (p: LiveProvider) =>
  p.levelReadOnly || p.current.gone === 4403 || p.current.gone === 4404 || p.current.gone === NO_GREETING || p.current.refused !== undefined;

/** Offers are a person's words: keyed by (person, page), never shown to whoever opens the page next in this tab. */
const offerKey = (owner: string, pageId: string) => `${owner}\n${pageId}`;

/** A person's copy of a page is gone from disk: so are its records. */
function copyGone(owner: string, pageId: string) {
  dropKept(owner, pageId);
  dropSaved(owner, pageId);
  unlistCopy(owner, pageId);
}

/** What a module's rooms hold, in its own terms. */
export interface RoomsConfig {
  /** Whether the doc holds the module's content (a restored disk copy shows at once). */
  hasContent(doc: Y.Doc): boolean;
  /** The text of what `doc` holds beyond the state vector `sv` (edits that can't be sent), for Copy; null: none. */
  keptText(doc: Y.Doc, sv: Uint8Array): KeptText | null;
  /** Why a replaced document's kept edits weren't added to it, in the module's words. */
  replacedWhy: string;
}

export interface LiveRooms {
  acquire(roomId: string, o: AcquireOptions): LiveDoc;
  /** Let a room's doc go now, whoever still holds it (access removed: nothing of it stays in memory). */
  drop(roomId: string): void;
  /** Every open room tries again now (the network came back). */
  nudge(): void;
  /** Close every room and drop every doc (sign-out, tests). */
  releaseAll(): void;
  count(): number;
  /** The open room's document, if this tab holds one. */
  heldDoc(roomId: string): Y.Doc | null;
  /** Hears about a room that was left with changes the server never confirmed (its socket closed after BOUND_MS). */
  onGaveUp(fn: (roomId: string) => void): () => void;
}

/** One module's live rooms. */
export function createLiveRooms(config: RoomsConfig): LiveRooms {
  const held = new Map<string, Held>();
  /** Text a replaced document's copy held, offered by the page's next live doc in this tab (never sent). */
  const offers = new Map<string, KeptText>();
  /** The document a page's room was last heard to serve in this tab (a page read may still name the old one). */
  const roomEpochs = new Map<string, string>();
  const gaveUpFns = new Set<(pageId: string) => void>();

  /** Hears about a page that was left with changes the server never confirmed (its room closed after BOUND_MS). */
  function onGaveUp(fn: (pageId: string) => void): () => void {
    gaveUpFns.add(fn);
    return () => void gaveUpFns.delete(fn);
  }

  // Closing the tab with edits the room hasn't confirmed asks first; leaving takes this window's presence out.
  let leaving: (() => void) | null = null;
  function watchLeaving() {
    if (leaving) return;
    const off = [
      warnOnLeave(() => [...held.values()].some((h) => h.provider.unconfirmed)),
      onLeave({ hide: () => held.forEach((h) => h.provider.leave()), show: () => held.forEach((h) => h.provider.back()), flush: () => held.forEach((h, id) => (h.provider.flush(), flushRecords(h, id))) }),
    ];
    leaving = () => off.forEach((f) => f());
  }

  /** The text of what a copy held beyond what the room was known to hold, for Copy (null: nothing). */
  function keptText(doc: Y.Doc, r: KeptRecord): KeptText | null {
    return config.keptText(doc, fromB64(r.sv));
  }

  /** The copy goes; when it held unconfirmed edits, their text is read out first (offered, never sent). */
  function forgetLocal(h: Held, name: string, done: () => void) {
    const local = h.local;
    h.local = null;
    const r = h.record;
    if (local && r) return void local.whenSynced.then(() => ((h.kept ??= keptText(h.doc, r)), done(), local.clearData())).catch(() => {});
    if (local) return void local.clearData().catch(() => {});
    if (r && typeof indexedDB !== "undefined") return void readAside(name, r).then((k) => ((h.kept = k), done()), () => {});
    if (typeof indexedDB !== "undefined") void clearDocument(name).catch(() => {});
  }

  /** A copy never loaded into the page (an open below edit): read into a doc of its own, then deleted. */
  async function readAside(name: string, r: KeptRecord): Promise<KeptText | null> {
    const aside = new Y.Doc();
    const local = new IndexeddbPersistence(name, aside);
    await local.whenSynced;
    const text = keptText(aside, r);
    await local.clearData();
    aside.destroy();
    return text;
  }

  /** Keeps the records in step with the provider. The saved mark (what a sign-out may remove) goes at once when
   *  anything is unconfirmed; the rest waits until the state held still for RECORD_MS, so typing that the room
   *  confirms key by key writes nothing per key. */
  function keepRecord(h: Held, owner: string, pageId: string) {
    if (h.provider.unconfirmed && h.marked) {
      h.marked = false;
      dropSaved(owner, pageId);
    }
    if (h.recordTimer) clearTimeout(h.recordTimer);
    h.recordTimer = setTimeout(() => writeRecords(h, owner, pageId), RECORD_MS);
  }

  /** The records as the provider stands now: the kept record while anything is unconfirmed; once nothing is and the
   *  room was joined, the saved mark. Only what differs from what is on disk is written. */
  function writeRecords(h: Held, owner: string, pageId: string) {
    if (h.recordTimer) clearTimeout(h.recordTimer);
    h.recordTimer = null;
    const p = h.provider;
    if (!p.unconfirmed) {
      if (h.keptOnDisk !== null) dropKept(owner, pageId);
      h.keptOnDisk = null;
      if (!h.marked && (p.current.status === "live" || p.current.saving === "saved")) {
        h.marked = true;
        markSaved(owner, pageId);
      }
      return;
    }
    if (h.marked) {
      h.marked = false;
      dropSaved(owner, pageId);
    }
    const known = p.knownVector();
    const sv = known ? toB64(known) : (h.record?.sv ?? toB64(Y.encodeStateVector(new Y.Doc())));
    if (sv === h.keptOnDisk) return;
    h.keptOnDisk = sv;
    writeKept(owner, pageId, { sv });
  }

  /** Records still waiting for their timer are written now (the tab hides or goes, the doc stops). */
  function flushRecords(h: Held, pageId: string) {
    if (h.recordTimer) writeRecords(h, h.owner, pageId);
  }

  /** The copy is of another document than the room's (its epoch changed): its unconfirmed text is offered on the
   *  page's next live doc, the copy and its records go, and this doc closes (the page opens the new one). */
  async function replaced(pageId: string, h: Held, o: AcquireOptions, name: string) {
    flushRecords(h, pageId);
    const local = h.local;
    h.local = null;
    if (local && !h.localLoaded) await local.whenSynced.catch(() => {});
    const r = readKept(o.owner, pageId) ?? h.record;
    const text = r ? keptText(h.doc, r) : null;
    if (text) offers.set(offerKey(o.owner, pageId), { ...text, why: config.replacedWhy });
    if (h.provider.roomEpoch) roomEpochs.set(pageId, h.provider.roomEpoch);
    dropKept(o.owner, pageId);
    dropEpoch(o.owner, pageId);
    await (local ? local.clearData() : typeof indexedDB !== "undefined" ? clearDocument(name) : Promise.resolve()).catch(() => {});
    copyGone(o.owner, pageId);
    const fns = [...h.fns];
    stop(pageId, h);
    fns.forEach((f) => f(h.provider.current));
  }

  /** At open: a copy of another document (stored epoch ≠ the page's) is read aside for its text, then deleted. */
  async function setAside(pageId: string, o: AcquireOptions, name: string, record: KeptRecord | null) {
    const text = record && typeof indexedDB !== "undefined" ? await readAside(name, record).catch(() => null) : null;
    if (text) offers.set(offerKey(o.owner, pageId), { ...text, why: config.replacedWhy });
    if (typeof indexedDB !== "undefined") await clearDocument(name).catch(() => {});
    copyGone(o.owner, pageId);
  }

  function start(pageId: string, o: AcquireOptions): Held {
    const doc = new Y.Doc({ gc: true });
    const stored = o.noLocal ? null : readEpoch(o.owner, pageId);
    const known = roomEpochs.get(pageId) ?? o.epoch ?? null;
    const other = !!stored && !!known && stored !== known;
    const onEpoch = (e: string) => void (roomEpochs.set(pageId, e), o.noLocal || writeEpoch(o.owner, pageId, e));
    const epoch = known ?? stored;
    // Only a page read without doc_epoch (and no greeting heard in this tab) may take an older server's path.
    const expectEpoch = !!known;
    const kept = o.noLocal ? null : readKept(o.owner, pageId);
    const record = other && !o.readOnly ? null : kept;
    // The copy owes what its record says wasn't confirmed: sent once it is loaded, Saved only when a stored message carried it.
    const keptVector = record && !o.readOnly && !other && typeof indexedDB !== "undefined" ? fromB64(record.sv) : null;
    const provider = new LiveProvider(pageId, doc, { connect: o.connect, readOnly: o.readOnly, onLevelChanged: () => o.onLevelChanged?.(), probe: o.probe, epoch, onEpoch, expectEpoch, keptVector });
    // What is on disk now: a copy of another document loses both records when it is set aside below.
    const marked = !o.noLocal && !other && readSaved(o.owner, pageId);
    const keptOnDisk = o.noLocal || other || !keptExists(o.owner, pageId) ? null : (kept?.sv ?? "");
    const h: Held = { owner: o.owner, doc, provider, local: null, localLoaded: false, users: 0, timer: null, fns: new Set(), record, kept: null, marked, keptOnDisk, recordTimer: null };
    const name = localName(o.owner, pageId);
    let forgot = !!o.noLocal;
    let replacing = false;
    const tell = () => {
      if (provider.current.gone === REPLACED) return void (replacing || ((replacing = true), void replaced(pageId, h, o, name)));
      if (mustForget(provider)) forget();
      else if (!forgot) keepRecord(h, o.owner, pageId);
      [...h.fns].forEach((f) => f(provider.current));
    };
    const forget = () => {
      if (forgot) return;
      forgot = true;
      if (h.recordTimer) clearTimeout(h.recordTimer);
      h.recordTimer = null;
      copyGone(o.owner, pageId);
      forgetLocal(h, name, tell);
    };
    provider.onState(tell);
    const openLocal = () => {
      if (h.stopped || forgot) return;
      try {
        // Listed before the database exists: a sign-out finds every copy of this person's even without databases().
        listCopy(o.owner, pageId);
        h.local = new IndexeddbPersistence(name, doc);
        // The disk copy keeps every edit (the guarantee when a last send never left the machine); what it loads
        // isn't a new write, but what the room lacks of it is sent on the next open and counts until stored.
        h.provider.fromDisk(h.local);
        void h.local.whenSynced.then(() => ((h.localLoaded = true), h.provider.diskLoaded(), tell()), () => {});
      } catch {
        h.local = null;
      }
    };
    if (o.readOnly) forget();
    else if (other) void setAside(pageId, o, name, kept).then(() => (onEpoch(known!), openLocal(), tell()));
    else if (!o.noLocal && typeof indexedDB !== "undefined") {
      if (known) onEpoch(known);
      openLocal();
    }
    provider.connect();
    return h;
  }

  function stop(pageId: string, h: Held) {
    if (h.stopped) return;
    h.stopped = true;
    if (held.get(pageId) === h) held.delete(pageId);
    h.provider.destroy();
    // Its last state change (offline) is the last thing recorded: written now, no timer outlives the doc.
    flushRecords(h, pageId);
    void h.local?.destroy().catch(() => {});
    h.doc.destroy();
  }

  function acquireLiveDoc(pageId: string, o: AcquireOptions): LiveDoc {
    watchLeaving();
    let h = held.get(pageId);
    // Started for another person (signed out and in, or not known yet): it leaves the map and ends on its own timer.
    if (h && h.owner !== o.owner) {
      held.delete(pageId);
      if (!h.users && !h.timer) stop(pageId, h);
      h = undefined;
    }
    if (!h) held.set(pageId, (h = start(pageId, o)));
    if (h.timer) clearTimeout(h.timer);
    h.timer = null;
    h.unhold?.();
    h.users++;
    h.provider.setHeld(true);
    if (h.gaveUp) {
      h.gaveUp = false;
      h.provider.connect();
    }
    if (h.provider.levelReadOnly !== o.readOnly) h.provider.setReadOnly(o.readOnly);
    const me = h;
    let released = false;
    return {
      pageId,
      doc: me.doc,
      provider: me.provider,
      synced: () => me.provider.current.synced || (me.localLoaded && config.hasContent(me.doc)),
      kept: () => me.kept ?? offers.get(offerKey(me.owner, pageId)) ?? null,
      keptSent: () => !!me.record && me.provider.sentOnJoin,
      onChange: (fn) => {
        me.fns.add(fn);
        return () => void me.fns.delete(fn);
      },
      release: () => {
        if (released) return;
        released = true;
        if (--me.users > 0) return;
        // Its open socket stays for the grace; a new one starts only to save unconfirmed changes.
        me.provider.setHeld(false);
        if (me.provider.unconfirmed) return holdUntilSaved(pageId, me);
        me.timer = setTimeout(() => me.users === 0 && stop(pageId, me), RELEASE_GRACE_MS);
      },
    };
  }

  /** Nobody shows the page but the server hasn't confirmed its changes: the room stays until it has (then the doc
   *  goes) or BOUND_MS passed; then the room closes, the doc stays for this tab's lifetime, and listeners hear it. */
  function holdUntilSaved(pageId: string, h: Held) {
    const off = h.provider.onState(() => !h.provider.unconfirmed && (done(), stop(pageId, h)));
    const done = () => (off(), h.timer && clearTimeout(h.timer), (h.timer = null), (h.unhold = undefined));
    h.unhold = done;
    h.timer = setTimeout(() => {
      done();
      if (h.stopped) return;
      if (!h.provider.unconfirmed) return stop(pageId, h);
      h.gaveUp = true;
      h.provider.disconnect();
      gaveUpFns.forEach((f) => f(pageId));
    }, BOUND_MS);
  }

  /** Let a page's doc go now, whoever still holds it (access removed: nothing of it stays in memory). */
  function dropLiveDoc(pageId: string) {
    const h = held.get(pageId);
    if (!h) return;
    if (h.timer) clearTimeout(h.timer);
    stop(pageId, h);
  }

  /** Every open room tries again now (the network came back). */
  function nudgeLiveDocs() {
    for (const h of held.values()) h.provider.nudge();
  }

  /** Close every room and drop every doc (sign-out, tests). */
  function releaseAllLiveDocs() {
    offers.clear();
    roomEpochs.clear();
    for (const [id, h] of Array.from(held)) {
      if (h.timer) clearTimeout(h.timer);
      stop(id, h);
    }
  }

  return {
    acquire: acquireLiveDoc,
    drop: dropLiveDoc,
    nudge: nudgeLiveDocs,
    releaseAll: releaseAllLiveDocs,
    count: () => held.size,
    /** The open room's document, if this tab holds one (its state vector asks the server only for what it lacks). */
    heldDoc: (pageId: string): Y.Doc | null => held.get(pageId)?.doc ?? null,
    onGaveUp,
  };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
