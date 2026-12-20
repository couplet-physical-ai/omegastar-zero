// A room's disk copy compacts every 500 updates without reading its own whole-doc update back.
// It stores exactly what y-indexeddb stores, and still takes in what another tab stored on the same copy.
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import * as idb from "lib0/indexeddb";
import { IndexeddbPersistence, PREFERRED_TRIM_SIZE } from "y-indexeddb";
import { DiskCopy } from "./diskCopy";

/** Every getAll answer (what a compaction reads back), as the byte length of each value. */
const reads: number[][] = [];
const getAll = IDBObjectStore.prototype.getAll;
IDBObjectStore.prototype.getAll = function (this: IDBObjectStore, ...a: Parameters<IDBObjectStore["getAll"]>) {
  const req = getAll.apply(this, a);
  req.addEventListener("success", () => reads.push((req.result as Uint8Array[]).map((u) => u.byteLength)));
  return req;
};

const WHOLE = 50_000;
const opened: IndexeddbPersistence[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((p) => p.destroy()));
  reads.length = 0;
});

/** A doc of about 70 KB: its whole-doc update is far bigger than any keystroke's.
 *  One client id, so two runs of the same edits store the same bytes. */
function bigDoc(): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = 1;
  doc.getText("t").insert(0, Array.from({ length: 3000 }, (_, i) => `line ${i} of the page`).join("\n"));
  return doc;
}

const tick = () => new Promise((r) => setTimeout(r, 1));
/** How many updates the copy counts as stored (y-indexeddb's own count). */
const sizeOf = ({ _dbsize }: IndexeddbPersistence) => _dbsize;

async function openCopy(Kind: typeof IndexeddbPersistence, name: string, doc: Y.Doc) {
  const copy = new Kind(name, doc);
  opened.push(copy);
  // Compaction starts at once after the 500th update (y-indexeddb waits a second).
  // oxlint-disable-next-line eslint/no-underscore-dangle -- y-indexeddb's own delay, no public accessor
  copy._storeTimeout = 0;
  await copy.whenSynced;
  // whenSynced comes before the copy counted what it holds: typing starts once it has.
  while (sizeOf(copy) === 0) await tick();
  return copy;
}

/** 500 one-character edits, then waits until the copy compacted them (its count of stored updates drops). */
async function typeAndCompact(doc: Y.Doc, copy: IndexeddbPersistence, ch: string) {
  for (let i = 0; i < PREFERRED_TRIM_SIZE; i++) doc.getText("t").insert(0, ch);
  while (sizeOf(copy) >= PREFERRED_TRIM_SIZE) await tick();
}

/** What the copy's database holds: its keys and every stored update. */
async function stored(name: string): Promise<{ keys: number[]; updates: Uint8Array[] }> {
  const db = await idb.openDB(name, () => {});
  const [store] = idb.transact(db, ["updates"], "readonly");
  const keys = (await idb.getAllKeys(store!)) as number[];
  const updates = (await idb.getAll(store!)) as Uint8Array[];
  db.close();
  return { keys, updates };
}

const loaded = (updates: Uint8Array[]) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.mergeUpdates(updates));
  return doc.getText("t").toString();
};

describe("a room's disk copy", () => {
  it("compacts without reading its own whole-doc update back, and stores what y-indexeddb stores", async () => {
    const runs = new Map<string, number[]>();
    for (const [label, Kind] of [["y-indexeddb", IndexeddbPersistence], ["disk copy", DiskCopy]] as const) {
      const doc = bigDoc();
      const copy = await openCopy(Kind, `copy-${label}`, doc);
      const whole: number[] = [];
      for (const ch of "abc") {
        reads.length = 0;
        await typeAndCompact(doc, copy, ch);
        whole.push(reads.flat().filter((n) => n > WHOLE).length);
      }
      runs.set(label, whole);
      expect(loaded((await stored(`copy-${label}`)).updates)).toBe(doc.getText("t").toString());
    }
    // y-indexeddb reads its whole-doc update back on every compaction after the first; this copy never does.
    expect(runs.get("y-indexeddb")).toEqual([0, 1, 1]);
    expect(runs.get("disk copy")).toEqual([0, 0, 0]);
    const theirs = await stored("copy-y-indexeddb");
    const mine = await stored("copy-disk copy");
    expect(mine.keys).toEqual(theirs.keys);
    expect(mine.updates).toEqual(theirs.updates);
  });

  it("still applies what another tab stored on the same copy when it compacts", async () => {
    const mine = bigDoc();
    const copy = await openCopy(DiskCopy, "shared", mine);
    await typeAndCompact(mine, copy, "a");
    // Another tab of the same person opens the same copy and types offline: its edit reaches only the disk.
    const other = new Y.Doc();
    await openCopy(DiskCopy, "shared", other);
    const before = (await stored("shared")).keys.length;
    other.getText("t").insert(0, "from the other tab ");
    while ((await stored("shared")).keys.length === before) await tick();
    expect(mine.getText("t").toString()).not.toContain("from the other tab");
    await typeAndCompact(mine, copy, "b");
    expect(mine.getText("t").toString()).toContain("from the other tab");
    expect(loaded((await stored("shared")).updates)).toBe(mine.getText("t").toString());
  });
});
