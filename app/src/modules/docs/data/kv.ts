// A small IndexedDB key-value store for Docs' cached answers (pages, trees, spaces). No IndexedDB (tests, a
// locked-down browser): it keeps nothing and Docs reads from the network.

const DB = "omega-star-docs";
const STORE = "kv";
/** Entries kept; the least recently written go first. */
export const KV_LIMIT = 300;

let opening: Promise<IDBDatabase | null> | null = null;
let owner = "";

/** Each signed-in person gets their own copy (a shared machine never shows one person's pages to another). */
export function setKvOwner(id: string) {
  if (id === owner) return;
  owner = id;
}

function db(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  opening ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        const s = req.result.createObjectStore(STORE);
        s.createIndex("at", "at");
      };
      req.onsuccess = () => resolve(req.result);
      req.addEventListener("error", () => resolve(null));
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return opening;
}

const k = (key: string) => `${owner}|${key}`;

export async function kvGet<T>(key: string): Promise<T | undefined> {
  const d = await db();
  if (!d || !owner) return undefined;
  return new Promise((resolve) => {
    try {
      const req = d.transaction(STORE, "readonly").objectStore(STORE).get(k(key));
      req.onsuccess = () => resolve((req.result as { v: T } | undefined)?.v);
      req.addEventListener("error", () => resolve(undefined));
    } catch {
      resolve(undefined);
    }
  });
}

let writes = 0;

/** A page's content past this much JSON text stays in memory only.
 *  Its live doc keeps a disk copy of its own.
 *  Cloning that much into this store on every read would hold the page up. */
export const DISK_CONTENT_LIMIT = 256 * 1024;

/** Whether `v` as JSON text runs past `limit` characters.
 *  It reads only that far, and counts within a few characters per value. */
export function jsonOver(v: unknown, limit: number): boolean {
  let left = limit;
  const stack: unknown[] = [v];
  while (stack.length && left >= 0) {
    const x = stack.pop();
    if (typeof x === "string") left -= x.length + 3;
    else if (Array.isArray(x)) {
      left -= 2;
      for (const y of x) stack.push(y);
    } else if (x && typeof x === "object") {
      for (const [key, y] of Object.entries(x)) {
        left -= key.length + 4;
        stack.push(y);
      }
    } else left -= 6;
  }
  return left < 0;
}

/** What goes on disk for `v`: all of it, except a large `content` (a page's body). */
export function diskForm(v: unknown): unknown {
  if (!v || typeof v !== "object" || !("content" in v) || !jsonOver(v.content, DISK_CONTENT_LIMIT)) return v;
  const { content: _, ...rest } = v;
  return rest;
}

export async function kvSet(key: string, v: unknown): Promise<void> {
  const d = await db();
  if (!d || !owner) return;
  try {
    const tx = d.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put({ v: diskForm(v), at: Date.now() }, k(key));
    if (++writes % 50 === 0) trim(d);
  } catch {
    /* quota or a closed db: memory only */
  }
}

/** Forget one key (content someone may no longer see). */
export async function kvDel(key: string): Promise<void> {
  const d = await db();
  if (!d || !owner) return;
  try {
    d.transaction(STORE, "readwrite").objectStore(STORE).delete(k(key));
  } catch {
    /* gone with the next trim or clear */
  }
}

/** Drop the oldest entries past KV_LIMIT. */
function trim(d: IDBDatabase) {
  try {
    const s = d.transaction(STORE, "readwrite").objectStore(STORE);
    const count = s.count();
    count.onsuccess = () => {
      let extra = count.result - KV_LIMIT;
      if (extra <= 0) return;
      const cur = s.index("at").openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c || extra-- <= 0) return;
        c.delete();
        c.continue();
      };
    };
  } catch {
    /* next time */
  }
}

/** Forget everything (sign-out). */
export async function kvClear(): Promise<void> {
  const d = await db();
  if (!d) return;
  try {
    d.transaction(STORE, "readwrite").objectStore(STORE).clear();
  } catch {
    /* nothing to clear */
  }
}

/** Forget one person's cached answers (a web sign-out); resolves once the delete is done or failed. */
export async function kvDropPerson(id: string): Promise<void> {
  const d = await db();
  if (!d || !id) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = d.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(IDBKeyRange.bound(`${id}|`, `${id}|\uffff`));
      for (const type of ["complete", "error", "abort"]) tx.addEventListener(type, () => resolve());
    } catch {
      resolve();
    }
  });
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
