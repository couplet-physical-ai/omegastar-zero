// Which disk copies hold edits the server hasn't confirmed, per (person, room), with the vector the room was known
// to hold then: a later open sends them, or offers their text when it can't (CONTRACT §6). localStorage: tiny.
// Every live room of this computer shares these records (their names began with Docs and stay as they are on disk),
// so a web sign-out finds every copy, whichever module made it.

const KEY = "omega-docs-kept:";

export interface KeptRecord {
  /** What the room was known to hold (base64 state vector) when the edits weren't confirmed yet. */
  sv: string;
  /** The room's document id when the server names one (a hook: a copy of another document merges nothing). */
  epoch?: string;
}

const key = (owner: string, pageId: string) => `${KEY}${owner}:${pageId}`;
const store = (): Storage | null => (typeof localStorage === "undefined" ? null : localStorage);

export const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
export const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export function readKept(owner: string, pageId: string): KeptRecord | null {
  try {
    const raw = store()?.getItem(key(owner, pageId));
    const r = raw ? (JSON.parse(raw) as Partial<KeptRecord>) : null;
    return r && typeof r.sv === "string" ? { sv: r.sv, ...(typeof r.epoch === "string" ? { epoch: r.epoch } : {}) } : null;
  } catch {
    return null;
  }
}

/** A kept record is there, readable or not (a sign-out keeps the copy either way). */
export function keptExists(owner: string, pageId: string): boolean {
  try {
    return store()?.getItem(key(owner, pageId)) != null;
  } catch {
    return true;
  }
}

export function writeKept(owner: string, pageId: string, r: KeptRecord) {
  try {
    store()?.setItem(key(owner, pageId), JSON.stringify(r));
  } catch {
    // A full or blocked store: the copy still holds the edits; only the later offer of their text is lost.
  }
}

export function dropKept(owner: string, pageId: string) {
  try {
    store()?.removeItem(key(owner, pageId));
  } catch {
    // Nothing to do.
  }
}

/** Pages of `owner` whose disk copy holds unconfirmed edits (never evicted; sign-out counts them). */
export function keptPages(owner: string): string[] {
  const s = store();
  if (!s) return [];
  const prefix = `${KEY}${owner}:`;
  const out: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k?.startsWith(prefix)) out.push(k.slice(prefix.length));
  }
  return out;
}

const EPOCH = "omega-docs-epoch:";

/** Which document (the room's `doc_epoch`) a person's disk copy of a page holds; null: not known yet. */
export function readEpoch(owner: string, pageId: string): string | null {
  try {
    return store()?.getItem(`${EPOCH}${owner}:${pageId}`) ?? null;
  } catch {
    return null;
  }
}

export function writeEpoch(owner: string, pageId: string, epoch: string) {
  try {
    store()?.setItem(`${EPOCH}${owner}:${pageId}`, epoch);
  } catch {
    // A full store: the next open can't compare, and treats the copy as this document's (as before epochs).
  }
}

export function dropEpoch(owner: string, pageId: string) {
  try {
    store()?.removeItem(`${EPOCH}${owner}:${pageId}`);
  } catch {
    // Nothing to do.
  }
}

// What a sign-out may remove (web, shared computers): only copies known to hold nothing unconfirmed

const SAVED = "omega-docs-saved:";
const COPIES = "omega-docs-copies:";
const WIPE = "omega-docs-wipe:";

const readList = (k: string): string[] => {
  try {
    const v: unknown = JSON.parse(store()?.getItem(k) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};
const writeList = (k: string, ids: string[]) => {
  try {
    if (ids.length) store()?.setItem(k, JSON.stringify(ids));
    else store()?.removeItem(k);
  } catch {
    // A full store: a later sign-out finds the copy through indexedDB.databases(), or keeps it.
  }
};

/** The copy holds nothing of its person's that the server hasn't confirmed (never written on "don't know"). */
export function markSaved(owner: string, pageId: string) {
  try {
    store()?.setItem(`${SAVED}${owner}:${pageId}`, "1");
  } catch {
    // Not marked: a sign-out keeps this copy.
  }
}

export function dropSaved(owner: string, pageId: string) {
  try {
    store()?.removeItem(`${SAVED}${owner}:${pageId}`);
  } catch {
    // Nothing to do.
  }
}

export function readSaved(owner: string, pageId: string): boolean {
  try {
    return store()?.getItem(`${SAVED}${owner}:${pageId}`) === "1";
  } catch {
    return false;
  }
}

/** Every disk copy of a person's, listed before its database is created (the sign-out's first source of names). */
export function listCopy(owner: string, pageId: string) {
  const ids = readList(COPIES + owner);
  if (!ids.includes(pageId)) writeList(COPIES + owner, [...ids, pageId]);
}

export function unlistCopy(owner: string, pageId: string) {
  const ids = readList(COPIES + owner);
  if (ids.includes(pageId)) writeList(COPIES + owner, ids.filter((x) => x !== pageId));
}

export const listedCopies = (owner: string): string[] => readList(COPIES + owner);

/** Copies a sign-out couldn't delete yet (another tab held them): finished at the next Docs start. */
export const toWipe = (owner: string): string[] => readList(WIPE + owner);
export const setToWipe = (owner: string, ids: string[]) => writeList(WIPE + owner, ids);

/** People with copies still to delete. */
export function wipeOwners(): string[] {
  const s = store();
  if (!s) return [];
  const out: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k?.startsWith(WIPE)) out.push(k.slice(WIPE.length));
  }
  return out;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
