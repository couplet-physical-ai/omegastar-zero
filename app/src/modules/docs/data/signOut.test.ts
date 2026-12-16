// @vitest-environment jsdom
// A web sign-out on a shared computer (overseer ruling, Nov 14): the person's confirmed copies and keys go; copies with
// unconfirmed changes, or not known to be confirmed, stay; a copy another tab holds goes at the next Docs start; an
// expired session removes nothing; the next person never opens any of them.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { forgetPerson, finishWipes, unsentWords, WIPE_WAIT_MS } from "./signOut";
import { listCopy, listedCopies, markSaved, readSaved, toWipe, toB64, writeKept } from "./keptRecord";
import { checkDocsOwner, resetDocsOwner, watchDocsOwner } from "./person";
import { setDocsOwner, setDocsWho } from "../host/docsHost";
import { FakeDocsServer } from "./fake";
import { acquireLiveDoc, releaseAllLiveDocs } from "./liveDoc";

const noop = () => {};

const opened = vi.hoisted(() => [] as string[]);
vi.mock("y-indexeddb", () => ({
  IndexeddbPersistence: class {
    whenSynced = Promise.resolve();
    constructor(name: string) {
      opened.push(name);
    }
    clearData = () => Promise.resolve();
    destroy = () => Promise.resolve();
  },
  clearDocument: () => Promise.resolve(),
}));

/** A browser's IndexedDB as far as a sign-out uses it: delete requests (some held by another tab), databases(). */
function fakeIdb(names: string[], o: { databases?: boolean } = {}) {
  const held = new Set<string>();
  const deleted: string[] = [];
  const idb = {
    deleteDatabase(name: string) {
      const req: { onsuccess?: () => void; onerror?: () => void; onblocked?: () => void } = {};
      queueMicrotask(() => {
        if (held.has(name)) return req.onblocked?.();
        deleted.push(name);
        req.onsuccess?.();
      });
      return req;
    },
    open: () => {
      throw new Error("no kv in this test");
    },
    ...(o.databases === false ? {} : { databases: async () => names.map((name) => ({ name })) }),
  };
  vi.stubGlobal("indexedDB", idb);
  return { held, deleted };
}

const SV = toB64(Y.encodeStateVector(new Y.Doc()));

beforeEach(() => {
  localStorage.clear();
  opened.length = 0;
});
afterEach(() => {
  vi.unstubAllGlobals();
  releaseAllLiveDocs();
  resetDocsOwner();
  setDocsOwner(() => null);
});

describe("a web sign-out", () => {
  it("removes the person's confirmed copies and keys; keeps unconfirmed ones, unmarked ones and unreadable records", async () => {
    listCopy("alice", "A");
    markSaved("alice", "A");
    listCopy("alice", "B");
    markSaved("alice", "B");
    writeKept("alice", "B", { sv: SV });
    listCopy("alice", "C");
    listCopy("alice", "E");
    markSaved("alice", "E");
    localStorage.setItem("omega-docs-kept:alice:E", "not json");
    markSaved("alice", "D");
    const idb = fakeIdb(["omega-docs:alice:A", "omega-docs:alice:B", "omega-docs:alice:C", "omega-docs:alice:D", "omega-docs:alice:E", "omega-docs:bob:A", "omega-star-docs"]);
    const keys = {
      "omz.docs.last.v2.alice": "{}", "omz.docs.tree-open.v2.alice.ENG": "[]", "omz.docs.recent.v2.alice.people": "[]",
      "omz.docs.reserve.v2.alice": "{}", "omz.docs.searches.v2.alice": "[]", "omz.docs.rail.v1.alice": "info",
      "omz.docs.recover.v1:alice:A": "{}", "omz.docs.recover.v1:alice:B": "{}", "omz.docs.reserve.v1": "{}", "os-docs:recent-pages": "[]",
    };
    Object.entries(keys).forEach(([k, v]) => localStorage.setItem(k, v));
    localStorage.setItem("omz.docs.searches.v2.bob", "[]");
    localStorage.setItem("omz.docs.last.v2.alice2", "{}");
    expect(unsentWords("alice")).toMatch(/^2 pages in Docs have changes that aren't saved yet\. Cancel to stay signed in/);

    const r = await forgetPerson("alice");
    expect(idb.deleted.toSorted()).toEqual(["omega-docs:alice:A", "omega-docs:alice:D"]);
    expect(r).toEqual({ removed: ["A", "D"], kept: ["B", "C", "E"], later: [] });
    expect(listedCopies("alice").toSorted()).toEqual(["B", "C", "E"]);
    expect(readSaved("alice", "A")).toBe(false);
    expect(readSaved("alice", "B")).toBe(true);
    const left = Object.keys(localStorage).filter((k) => k.startsWith("omz.docs.") || k.startsWith("os-docs:")).toSorted();
    expect(left).toEqual(["omz.docs.last.v2.alice2", "omz.docs.recover.v1:alice:B", "omz.docs.searches.v2.bob"]);
  });

  it("without indexedDB.databases() the list kept as copies were made still finds them", async () => {
    listCopy("alice", "A");
    markSaved("alice", "A");
    const idb = fakeIdb([], { databases: false });
    expect((await forgetPerson("alice")).removed).toEqual(["A"]);
    expect(idb.deleted).toEqual(["omega-docs:alice:A"]);
  });

  it("a copy another tab holds open: bounded wait, then the sign-out goes on; the next Docs start removes it, unless the person is back", async () => {
    listCopy("alice", "A");
    markSaved("alice", "A");
    const idb = fakeIdb(["omega-docs:alice:A"]);
    idb.held.add("omega-docs:alice:A");
    const t0 = performance.now();
    const r = await forgetPerson("alice", 40);
    expect(performance.now() - t0).toBeLessThan(WIPE_WAIT_MS);
    expect(r.later).toEqual(["A"]);
    expect(toWipe("alice")).toEqual(["A"]);
    // The same person signed in again: their copy is theirs, the list goes.
    await finishWipes("alice", 40);
    expect(toWipe("alice")).toEqual([]);
    expect(idb.deleted).toEqual([]);
    // Anyone else, or nobody known yet: removed once the other tab let go.
    await forgetPerson("alice", 40);
    idb.held.clear();
    await finishWipes(null, 40);
    expect(idb.deleted).toEqual(["omega-docs:alice:A"]);
    expect(localStorage.getItem("omega-docs-wipe:alice")).toBeNull();
    expect(listedCopies("alice")).toEqual([]);
  });

  it("an expired session (signed out with no dialog, or in another tab) removes nothing", async () => {
    listCopy("alice", "A");
    markSaved("alice", "A");
    localStorage.setItem("omz.docs.last.v2.alice", "{}");
    const idb = fakeIdb(["omega-docs:alice:A"]);
    let signedIn: boolean | null = true;
    let fire = noop;
    setDocsWho({ person: () => (signedIn ? "alice" : null), signedIn: () => signedIn, watch: (fn) => ((fire = fn), () => {}) });
    watchDocsOwner();
    signedIn = false;
    fire();
    await new Promise((r) => setTimeout(r, 10));
    expect(idb.deleted).toEqual([]);
    expect(readSaved("alice", "A")).toBe(true);
    expect(localStorage.getItem("omz.docs.last.v2.alice")).toBe("{}");
  });

  it("the next person's Docs opens none of them: their own copy names, never the last person's", async () => {
    fakeIdb([]);
    const s = new FakeDocsServer();
    s.addSpace("ENG", "Engineering");
    const page = s.addPage("ENG", "Doc").id;
    writeKept("alice", page, { sv: SV });
    listCopy("alice", page);
    await forgetPerson("alice");
    setDocsOwner(() => "bob");
    checkDocsOwner();
    const l = acquireLiveDoc(page, { connect: s.socket, readOnly: false, owner: "bob" });
    await new Promise((r) => setTimeout(r, 0));
    expect(opened).toEqual([`omega-docs:bob:${page}`]);
    expect(l.kept()).toBeNull();
    expect(listedCopies("alice")).toEqual([page]);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
