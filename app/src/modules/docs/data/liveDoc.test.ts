// @vitest-environment jsdom
// The page's disk copy goes when the room says the edits in it can't be kept (CONTRACT §6): a cold open below edit,
// a level dropping to view/comment, 4403/4404. Edits the room never took live for this tab only.

import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDocsServer } from "./fake";
import { wouldWarn } from "./leave";
import { RECORD_MS, acquireLiveDoc, dropLiveDoc, liveDocCount, onGaveUp, releaseAllLiveDocs } from "./liveDoc";
import { BOUND_MS } from "./saved";
import { listedCopies, readEpoch, readKept, readSaved } from "./keptRecord";
import { NO_GREETING, REPLACED, REPLACED_WORDS } from "./liveCodes";
import type { SocketFactory } from "./transport";
import * as decoding from "lib0/decoding";

const idb = vi.hoisted(() => ({ opened: [] as string[], cleared: [] as string[], deleted: [] as string[], updates: 0, snapshots: 0, disk: new Map<string, Uint8Array[]>() }));
// A disk that keeps what it is given per name and loads it into the doc on open, as y-indexeddb does.
vi.mock("y-indexeddb", async () => {
  const Yjs = await import("yjs");
  return {
  IndexeddbPersistence: class {
    whenSynced = Promise.resolve();
    constructor(readonly name: string, doc?: Y.Doc) {
      idb.opened.push(name);
      for (const u of idb.disk.get(name) ?? []) Yjs.applyUpdate(doc!, u, this);
      // oxlint-disable-next-line eslint/no-underscore-dangle -- y-indexeddb's own handler name
      doc?.on("update", this._storeUpdate);
    }
    _storeUpdate = (u: Uint8Array, origin: unknown) => {
      idb.updates++;
      if (origin !== this) idb.disk.set(this.name, [...(idb.disk.get(this.name) ?? []), u]);
    };
    clearData() {
      idb.cleared.push(this.name);
      idb.disk.delete(this.name);
      return Promise.resolve();
    }
    destroy() {
      return Promise.resolve();
    }
  },
  clearDocument: (name: string) => (idb.deleted.push(name), idb.disk.delete(name), Promise.resolve()),
  storeState: () => (idb.snapshots++, Promise.resolve()),
  };
});

const flush = () => new Promise((r) => setTimeout(r, 0));
/** The records' write-behind: a timer started at the last state change fires before one started after it. */
const recorded = () => new Promise((r) => setTimeout(r, RECORD_MS));

/** localStorage writes from now on, as "set <key prefix>" / "remove <key prefix>" (vi.restoreAllMocks ends it). */
function storageWrites(): string[] {
  const out: string[] = [];
  const { setItem, removeItem } = Storage.prototype;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
    out.push(`set ${k.split(":")[0]}`);
    setItem.call(this, k, v);
  });
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, k: string) {
    out.push(`remove ${k.split(":")[0]}`);
    removeItem.call(this, k);
  });
  return out;
}

describe("the page's disk copy", () => {
  let s: FakeDocsServer;
  let pageId: string;
  beforeEach(() => {
    vi.stubGlobal("indexedDB", {});
    idb.opened.length = idb.cleared.length = idb.deleted.length = 0;
    idb.disk.clear();
    idb.updates = idb.snapshots = 0;
    s = new FakeDocsServer();
    s.addSpace("ENG", "Engineering");
    pageId = s.addPage("ENG", "Doc").id;
  });
  afterEach(() => {
    releaseAllLiveDocs();
    vi.unstubAllGlobals();
  });

  it("a cold open below edit never loads it and deletes it: the page starts from the room's state", () => {
    acquireLiveDoc(pageId, { connect: s.socket, readOnly: true, owner: "me" });
    expect(idb.opened).toEqual([]);
    expect(idb.deleted).toEqual([`omega-docs:me:${pageId}`]);
  });

  it("is kept at edit level and dropped once the room shuts with 4403", async () => {
    acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: "me" });
    await flush();
    expect(idb.opened).toEqual([`omega-docs:me:${pageId}`]);
    expect(idb.cleared).toEqual([]);
    s.kick(pageId, 4403);
    expect(idb.cleared).toEqual([`omega-docs:me:${pageId}`]);
  });

  it("is dropped when the level falls to view while open", async () => {
    const l = acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: "me" });
    await flush();
    l.provider.setReadOnly(true);
    expect(idb.cleared).toEqual([`omega-docs:me:${pageId}`]);
  });

  it("dropLiveDoc lets the doc go now, whoever holds it; a later release doesn't touch a newer one", async () => {
    const a = acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: "me" });
    await flush();
    dropLiveDoc(pageId);
    expect(a.doc.isDestroyed).toBe(true);
    expect(liveDocCount()).toBe(0);
    const b = acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: "me" });
    a.release();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.doc.isDestroyed).toBe(false);
    expect(liveDocCount()).toBe(1);
  });

  it("two people on one computer: a doc started for one is never handed to the next, nor one started before /me", async () => {
    const a = acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: "alice" });
    await flush();
    s.dropWrites = 1;
    const p = new Y.XmlElement("paragraph");
    p.insert(0, [new Y.XmlText("alice's words the room dropped")]);
    a.doc.getXmlFragment("default").push([p]);
    await flush();
    a.release();
    // Bob signs in on the same computer and opens the page within the release grace: a doc of his own.
    const b = acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: "bob" });
    await flush();
    await flush();
    expect(b.doc).not.toBe(a.doc);
    expect(b.doc.getXmlFragment("default").toString()).not.toContain("alice's words");
    expect(idb.opened).toEqual([`omega-docs:alice:${pageId}`, `omega-docs:bob:${pageId}`]);
    b.release();

    // Opened before the person was known (no disk copy), then known: the person's own copy is loaded.
    releaseAllLiveDocs();
    idb.opened.length = 0;
    const anon = acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: "anonymous", noLocal: true });
    anon.release();
    const known = acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: "alice" });
    await flush();
    await flush();
    expect(known.doc).not.toBe(anon.doc);
    expect(idb.opened).toEqual([`omega-docs:alice:${pageId}`]);
    expect(known.doc.getXmlFragment("default").toString()).toContain("alice's words the room dropped");
  });

  it("a tab closed with an edit the room dropped: the disk has it, and the page's next open sends it", async () => {
    const a = acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: "me" });
    await flush();
    s.dropWrites = 1;
    const p = new Y.XmlElement("paragraph");
    p.insert(0, [new Y.XmlText("typed just before closing")]);
    a.doc.getXmlFragment("default").push([p]);
    await flush();
    const room = () => s.docOf(pageId)!.getXmlFragment("default").toString();
    expect(room()).not.toContain("typed just before closing");
    // The tab goes: no release, no flush, nothing more on the wire.
    a.provider.destroy();
    releaseAllLiveDocs();
    await flush();
    const b = acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: "me" });
    await flush();
    await flush();
    expect(b.doc.getXmlFragment("default").toString()).toContain("typed just before closing");
    expect(room()).toContain("typed just before closing");
  });
});

const write = (d: Y.Doc, t: string) => {
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(t)]);
  d.getXmlFragment("default").push([p]);
};
const body = (d: Y.Doc) => d.getXmlFragment("default").toString();

describe("leaving a page the server hasn't confirmed", () => {
  let s: FakeDocsServer;
  let pageId: string;
  const open = () => acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: "me" });
  beforeEach(() => {
    vi.stubGlobal("indexedDB", {});
    idb.updates = idb.snapshots = 0;
    idb.disk.clear();
    s = new FakeDocsServer();
    s.acks = true;
    s.holdStores = true;
    s.addSpace("ENG", "Engineering");
    pageId = s.addPage("ENG", "Doc").id;
  });
  afterEach(() => {
    vi.useRealTimers();
    releaseAllLiveDocs();
    vi.unstubAllGlobals();
  });

  it("the disk keeps an edit the store never got; the tab closes; the next open sends it, Saving until the store's ack, then Saved", async () => {
    const l = open();
    await flush();
    write(l.doc, "not stored yet");
    await flush();
    expect(l.provider.current.saving).toBe("pending");
    expect(idb.updates).toBe(1);
    // The tab goes before the store: no ack ever reaches it, and the room forgets what it hadn't stored.
    l.provider.destroy();
    releaseAllLiveDocs();
    s.restartRoom(pageId);
    expect(s.docOf(pageId)!.getXmlFragment("default").toString()).not.toContain("not stored yet");
    await flush();
    const again = open();
    await flush();
    await flush();
    expect(again.doc.getXmlFragment("default").toString()).toContain("not stored yet");
    expect(again.provider.current.saving).toBe("pending");
    s.flushStores(pageId);
    await flush();
    expect(again.provider.current.saving).toBe("saved");
    expect(s.docOf(pageId)!.getXmlFragment("default").toString()).toContain("not stored yet");
  });

  it("a deletion the store never confirmed: its record is kept and a tab close asks; the next open sends it, Saving until its count, then Saved", async () => {
    const l = open();
    await flush();
    write(l.doc, "stays");
    write(l.doc, "goes");
    await flush();
    s.flushStores(pageId);
    await flush();
    expect(l.provider.current.saving).toBe("saved");
    expect(readKept("me", pageId)).toBeNull();
    expect(wouldWarn()).toBe(false);
    s.dropWrites = 1;
    const frag = l.doc.getXmlFragment("default");
    l.doc.transact(() => frag.delete(1, 1));
    await flush();
    s.flushStores(pageId);
    await flush();
    expect(l.provider.current.saving).toBe("pending");
    await recorded();
    expect(readKept("me", pageId)).not.toBeNull();
    expect(wouldWarn()).toBe(true);
    // The tab goes: the room never had the deletion.
    l.provider.destroy();
    releaseAllLiveDocs();
    s.restartRoom(pageId);
    expect(body(s.docOf(pageId)!)).toContain("goes");
    const again = open();
    await flush();
    await flush();
    expect(body(again.doc)).not.toContain("goes");
    expect(body(s.docOf(pageId)!)).not.toContain("goes");
    expect(again.provider.current.saving).toBe("pending");
    expect(wouldWarn()).toBe(true);
    s.flushStores(pageId);
    await flush();
    expect(again.provider.current.saving).toBe("saved");
    await recorded();
    expect(readKept("me", pageId)).toBeNull();
    expect(wouldWarn()).toBe(false);
  });

  it("the saved mark (what a sign-out may remove): written once joined with nothing owed, gone before a change reaches the disk, back once stored", async () => {
    const l = open();
    await flush();
    await flush();
    await recorded();
    expect(readSaved("me", pageId)).toBe(true);
    expect(listedCopies("me")).toContain(pageId);
    const atDisk: boolean[] = [];
    // Registered after the copy's own listener: by the time the disk takes the change, the mark is already gone.
    l.doc.on("update", () => void atDisk.push(readSaved("me", pageId)));
    write(l.doc, "not stored yet");
    expect(atDisk).toEqual([false]);
    await recorded();
    expect(readKept("me", pageId)).not.toBeNull();
    s.flushStores(pageId);
    await flush();
    expect(l.provider.current.saving).toBe("saved");
    await recorded();
    expect(readSaved("me", pageId)).toBe(true);
    expect(readKept("me", pageId)).toBeNull();
  });

  it("keeps the room until the server confirms (then the doc goes), and a tab close asks meanwhile", async () => {
    const l = open();
    await flush();
    write(l.doc, "left while saving");
    l.release();
    await flush();
    expect(liveDocCount()).toBe(1);
    expect(wouldWarn()).toBe(true);
    s.flushStores(pageId);
    await flush();
    expect(liveDocCount()).toBe(0);
    expect(wouldWarn()).toBe(false);
  });

  it("gives up after BOUND_MS: the room closes, the doc stays for this tab and says so; opening the page again retries", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const heard: string[] = [];
    const off = onGaveUp((id) => heard.push(id));
    const l = open();
    await vi.advanceTimersByTimeAsync(0);
    write(l.doc, "never stored");
    l.release();
    await vi.advanceTimersByTimeAsync(BOUND_MS);
    expect(heard).toEqual([pageId]);
    expect(liveDocCount()).toBe(1);
    expect(l.provider.current.status).toBe("offline");
    expect(wouldWarn()).toBe(true);
    const again = open();
    expect(again.doc).toBe(l.doc);
    await vi.advanceTimersByTimeAsync(0);
    expect(again.provider.current.status).toBe("live");
    // A count is per socket: the new one sends what's owed again, and only its stored count says Saved.
    expect(again.provider.current.saving).not.toBe("saved");
    s.flushStores(pageId);
    await vi.advanceTimersByTimeAsync(0);
    expect(again.provider.current.saving).toBe("saved");
    off();
  });
});

const text = (d: Y.Doc) => d.getXmlFragment("default").toString();

describe("a disk copy with edits the server never confirmed (CONTRACT §6)", () => {
  let s: FakeDocsServer;
  let pageId: string;
  let contentFrames = 0;
  /** Counts the document content this client sends (sync step 2s and updates that carry anything). */
  const connect: SocketFactory = (id, h) => {
    const sock = s.socket(id, h);
    return {
      send: (f) => {
        const d = decoding.createDecoder(f);
        if (decoding.readVarUint(d) === 0 && decoding.readVarUint(d) !== 0 && decoding.readVarUint8Array(d).length > 2) contentFrames++;
        sock.send(f);
      },
      close: () => sock.close(),
    };
  };
  const open = (owner: string, readOnly = false, epoch?: string) => acquireLiveDoc(pageId, { connect, readOnly, owner, ...(epoch ? { epoch } : {}) });
  /** The tab goes with no last send: its room is shut and nothing more leaves. */
  const closeTab = async (l: ReturnType<typeof open>) => {
    l.provider.destroy();
    releaseAllLiveDocs();
    await flush();
  };
  /** One person's edit the room drops, then the tab closes: only the disk copy has it. */
  async function keptBy(owner: string, words: string, epoch?: string) {
    const l = open(owner, false, epoch);
    await flush();
    s.dropWrites = 1;
    write(l.doc, words);
    await flush();
    expect(text(s.docOf(pageId)!)).not.toContain(words);
    await recorded();
    expect(readKept(owner, pageId)).not.toBeNull();
    await closeTab(l);
  }
  beforeEach(() => {
    vi.stubGlobal("indexedDB", {});
    localStorage.clear();
    idb.opened.length = idb.cleared.length = idb.deleted.length = 0;
    idb.disk.clear();
    contentFrames = 0;
    s = new FakeDocsServer();
    s.acks = true;
    s.addSpace("ENG", "Engineering");
    pageId = s.addPage("ENG", "Doc").id;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    releaseAllLiveDocs();
    vi.unstubAllGlobals();
  });

  it("is keyed by person and page: another person signed in never loads or sends it; its owner's next open sends it and says so once", async () => {
    await keptBy("alice", "alice's words");
    const bob = open("bob");
    await flush();
    await flush();
    expect(text(bob.doc)).not.toContain("alice's words");
    expect(text(s.docOf(pageId)!)).not.toContain("alice's words");
    expect(bob.keptSent()).toBe(false);
    expect(idb.opened.at(-1)).toBe(`omega-docs:bob:${pageId}`);
    await closeTab(bob);
    const alice = open("alice");
    await flush();
    await flush();
    expect(text(s.docOf(pageId)!)).toContain("alice's words");
    expect(alice.keptSent()).toBe(true);
    await vi.waitFor(() => expect(alice.provider.current.saving).toBe("saved"));
    await recorded();
    expect(readKept("alice", pageId)).toBeNull();
  });

  it("a record lives only while edits are unconfirmed, and a plain open says nothing", async () => {
    const l = open("alice");
    await flush();
    write(l.doc, "stored at once");
    await flush();
    await flush();
    expect(text(s.docOf(pageId)!)).toContain("stored at once");
    await vi.waitFor(() => expect(l.provider.current.saving).toBe("saved"));
    // Confirmed before its state held still: no record was ever written.
    await recorded();
    expect(readKept("alice", pageId)).toBeNull();
    expect(l.keptSent()).toBe(false);
  });

  it("typing the room confirms key by key writes no record per key: the saved mark goes once, comes back after the pause", async () => {
    const l = open("alice");
    await flush();
    await recorded();
    expect(readSaved("alice", pageId)).toBe(true);
    const writes = storageWrites();
    // The records' timer runs only when the test moves the clock: a slow box can't fire it between two keys.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (let i = 0; i < 20; i++) {
      write(l.doc, `key ${i}`);
      await vi.advanceTimersByTimeAsync(0);
      expect(l.provider.current.saving).toBe("saved");
    }
    // Only the saved mark went, before the first key reached the disk (a sign-out never removes this copy meanwhile).
    expect(writes).toEqual(["remove omega-docs-saved"]);
    await vi.advanceTimersByTimeAsync(RECORD_MS);
    expect(writes).toEqual(["remove omega-docs-saved", "set omega-docs-saved"]);
    expect(readKept("alice", pageId)).toBeNull();
  });

  it("a key the store doesn't take: its kept record once the state held still for RECORD_MS, or at once when the tab hides", async () => {
    const l = open("alice");
    await flush();
    await recorded();
    const writes = storageWrites();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    s.dropWrites = 1;
    write(l.doc, "dropped");
    await vi.advanceTimersByTimeAsync(0);
    expect(l.provider.current.saving).toBe("pending");
    expect(writes).toEqual(["remove omega-docs-saved"]);
    await vi.advanceTimersByTimeAsync(RECORD_MS - 1);
    expect(readKept("alice", pageId)).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toEqual(["remove omega-docs-saved", "set omega-docs-kept"]);
    expect(readKept("alice", pageId)).not.toBeNull();
    // Another dropped key on a fresh copy, and the tab hides before RECORD_MS.
    vi.useRealTimers();
    await closeTab(l);
    localStorage.clear();
    const again = open("alice");
    await flush();
    await recorded();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    writes.length = 0;
    s.dropWrites = 1;
    write(again.doc, "dropped too");
    await vi.advanceTimersByTimeAsync(0);
    expect(readKept("alice", pageId)).toBeNull();
    dispatchEvent(new Event("pagehide"));
    expect(readKept("alice", pageId)).not.toBeNull();
    expect(writes).toEqual(["remove omega-docs-saved", "set omega-docs-kept"]);
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });

  it("the next open at view level sends nothing: the kept text is offered to copy, out of the page, and the copy goes", async () => {
    await keptBy("alice", "typed before access changed");
    s.pages.get(pageId)!.meta.my_level = "view";
    contentFrames = 0;
    const l = open("alice", true);
    await flush();
    await flush();
    await flush();
    expect(contentFrames).toBe(0);
    expect(text(s.docOf(pageId)!)).not.toContain("typed before access changed");
    expect(text(l.doc)).not.toContain("typed before access changed");
    expect(l.kept()?.text).toContain("typed before access changed");
    expect(idb.cleared).toContain(`omega-docs:alice:${pageId}`);
    expect(readKept("alice", pageId)).toBeNull();
  });

  const A = "0190a000-0000-7000-8000-0000000000a1";
  const B = "0190a000-0000-7000-8000-0000000000b2";

  it("a copy of document A when the page now holds document B (its epoch): nothing merged or sent, A's text offered", async () => {
    s.pages.get(pageId)!.epoch = A;
    await keptBy("alice", "words typed into A", A);
    expect(readEpoch("alice", pageId)).toBe(A);
    s.replaceDocument(pageId, "the new document", B);
    contentFrames = 0;
    const l = open("alice", false, B);
    for (let i = 0; i < 4; i++) await flush();
    expect(contentFrames).toBe(0);
    expect(text(s.docOf(pageId)!)).toContain("the new document");
    expect(text(s.docOf(pageId)!)).not.toContain("words typed into A");
    expect(text(l.doc)).not.toContain("words typed into A");
    expect(text(l.doc)).toContain("the new document");
    expect(l.kept()).toMatchObject({ why: REPLACED_WORDS });
    expect(l.kept()!.text).toContain("words typed into A");
    expect(readKept("alice", pageId)).toBeNull();
    expect(readEpoch("alice", pageId)).toBe(B);
    expect(l.keptSent()).toBe(false);
    // Alice's offered words are hers: bob opening the page next in this tab is offered nothing.
    l.release();
    const bob = open("bob", false, B);
    await flush();
    expect(bob.doc).not.toBe(l.doc);
    expect(bob.kept()).toBeNull();
  });

  it("a page read still naming A while the room greets B: shut before its sync with nothing sent; the next live doc holds B and offers A's text", async () => {
    s.pages.get(pageId)!.epoch = A;
    await keptBy("alice", "words typed into A", A);
    s.replaceDocument(pageId, "the new document", B);
    contentFrames = 0;
    const stale = open("alice", false, A);
    let replacedSeen = false;
    stale.onChange((st) => void (st.gone === REPLACED && (replacedSeen = true)));
    for (let i = 0; i < 4; i++) await flush();
    expect(replacedSeen).toBe(true);
    expect(contentFrames).toBe(0);
    expect(text(s.docOf(pageId)!)).not.toContain("words typed into A");
    // What the page does on REPLACED: open the page's live doc again (still with the stale page read).
    const l = open("alice", false, A);
    for (let i = 0; i < 4; i++) await flush();
    expect(l.provider.current.status).toBe("live");
    expect(text(l.doc)).toBe(text(s.docOf(pageId)!));
    expect(text(l.doc)).not.toContain("words typed into A");
    expect(contentFrames).toBe(0);
    expect(l.kept()!.text).toContain("words typed into A");
    expect(readEpoch("alice", pageId)).toBe(B);
  });

  it("the page read carried doc_epoch but the socket's first frame isn't the greeting: shut, nothing merged or sent, the kept text offered", async () => {
    s.pages.get(pageId)!.epoch = A;
    await keptBy("alice", "kept while epochs were known", A);
    s.pages.get(pageId)!.epoch = undefined;
    contentFrames = 0;
    const l = open("alice", false, A);
    for (let i = 0; i < 4; i++) await flush();
    expect(l.provider.current).toMatchObject({ status: "gone", gone: NO_GREETING, readOnly: true });
    expect(contentFrames).toBe(0);
    expect(text(s.docOf(pageId)!)).not.toContain("kept while epochs were known");
    expect(l.kept()?.text).toContain("kept while epochs were known");
    expect(readKept("alice", pageId)).toBeNull();
    l.provider.connect();
    await flush();
    expect(contentFrames).toBe(0);
  });

  it("a page read without doc_epoch (an older server): no greeting expected, the kept edit is sent", async () => {
    await keptBy("alice", "kept on an older server");
    const l = open("alice");
    await vi.waitFor(() => expect(text(s.docOf(pageId)!)).toContain("kept on an older server"));
    expect(l.provider.current.gone).toBeNull();
    expect(l.keptSent()).toBe(true);
  });

  it("the same document (same epoch): the kept edit is sent as before", async () => {
    s.pages.get(pageId)!.epoch = A;
    await keptBy("alice", "kept in A", A);
    const l = open("alice", false, A);
    await vi.waitFor(() => expect(text(s.docOf(pageId)!)).toContain("kept in A"));
    expect(l.kept()).toBeNull();
    expect(l.keptSent()).toBe(true);
  });

  it("the next open of a page gone (4404) sends nothing and offers the kept text; the copy goes", async () => {
    await keptBy("alice", "typed before it was deleted");
    s.pages.get(pageId)!.meta.deleted_at = new Date().toISOString();
    contentFrames = 0;
    const l = open("alice");
    await flush();
    await flush();
    expect(l.provider.current.gone).toBe(4404);
    expect(contentFrames).toBe(0);
    expect(l.kept()?.text).toContain("typed before it was deleted");
    expect(idb.cleared).toContain(`omega-docs:alice:${pageId}`);
    expect(readKept("alice", pageId)).toBeNull();
  });
});

describe("a refused update (1008)", () => {
  it("drops the disk copy and its record: the next open never sends the refused part again", async () => {
    vi.stubGlobal("indexedDB", {});
    localStorage.clear();
    idb.cleared.length = 0;
    const s = new FakeDocsServer();
    s.acks = true;
    s.holdStores = true;
    s.addSpace("ENG", "Engineering");
    const pageId = s.addPage("ENG", "Doc").id;
    const l = acquireLiveDoc(pageId, { connect: s.socket, readOnly: false, owner: "alice" });
    await flush();
    const p = new Y.XmlElement("paragraph");
    p.insert(0, [new Y.XmlText("refused words")]);
    l.doc.getXmlFragment("default").push([p]);
    await flush();
    await recorded();
    expect(readKept("alice", pageId)).not.toBeNull();
    s.kick(pageId, 1008, "room_update_unsupported");
    await flush();
    await flush();
    expect(l.provider.current).toMatchObject({ refused: "room_update_unsupported", readOnly: true });
    expect(idb.cleared).toContain(`omega-docs:alice:${pageId}`);
    expect(readKept("alice", pageId)).toBeNull();
    releaseAllLiveDocs();
    vi.unstubAllGlobals();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
