// A room's disk copy: y-indexeddb, with one change to how it compacts. Past 500 stored updates, y-indexeddb reads
// back what was stored since its last read and applies it to the live doc. It then writes the whole doc as one
// update and deletes the older ones. Its read mark never moves past that whole-doc update, so every later compaction
// decoded and applied the entire document on the main thread. This copy moves the mark past its own update.
// What is stored is exactly what y-indexeddb stores. Updates from another tab on the same copy are still applied.

import * as Y from "yjs";
import * as idb from "lib0/indexeddb";
import { IndexeddbPersistence, PREFERRED_TRIM_SIZE, fetchUpdates } from "y-indexeddb";

export { clearDocument } from "y-indexeddb";

/** y-indexeddb's compaction (its storeState past 500 updates) without reading its own whole-doc update back. */
async function compact(copy: IndexeddbPersistence): Promise<void> {
  const store = await fetchUpdates(copy);
  const { _destroyed: destroyed, _dbsize: size, _dbref: read } = copy;
  if (destroyed || size < PREFERRED_TRIM_SIZE) return;
  const key = (await idb.rtop(store.add(Y.encodeStateAsUpdate(copy.doc)))) as number;
  await idb.del(store, idb.createIDBKeyRangeUpperBound(read, true));
  // Nothing was stored between the read and this update: the next compaction starts after it.
  // oxlint-disable-next-line eslint/no-underscore-dangle -- y-indexeddb's own read mark, no public accessor
  if (key === read && copy._dbref === read) copy._dbref = key + 1;
  const count = await idb.count(store);
  // oxlint-disable-next-line eslint/no-underscore-dangle -- y-indexeddb's own count, no public accessor
  copy._dbsize = count;
}

export class DiskCopy extends IndexeddbPersistence {
  constructor(name: string, doc: Y.Doc) {
    super(name, doc);
    // y-indexeddb stores each update and starts its compaction from this handler; ours runs instead of its own.
    const { _storeUpdate: theirs } = this;
    const mine = (update: Uint8Array, origin: unknown) => {
      theirs(update, origin);
      const { _storeTimeoutId: started, _storeTimeout: wait } = this;
      if (started == null) return;
      clearTimeout(started);
      // oxlint-disable-next-line eslint/no-underscore-dangle -- y-indexeddb's own timer, no public accessor
      this._storeTimeoutId = setTimeout(() => void ((this._storeTimeoutId = null), compact(this).catch(() => {})), wait);
    };
    doc.off("update", theirs);
    // oxlint-disable-next-line eslint/no-underscore-dangle -- y-indexeddb's own handler, unregistered by its destroy()
    this._storeUpdate = mine;
    doc.on("update", mine);
  }
}
