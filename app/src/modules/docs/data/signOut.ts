// Signing out of the web app on a shared computer (overseer ruling, Nov 14): an explicit sign-out removes the person's
// Docs copies known to hold nothing unconfirmed, and their per-person keys. A copy with unconfirmed changes, or one not
// known to be confirmed (no saved mark), stays; the person was told first. An expired session removes nothing; the
// desktop removes nothing (the OS account is the person's own). Loaded lazily, by the sign-out dialog and Docs' start.

import { dropEpoch, dropSaved, keptExists, keptPages, listedCopies, readSaved, setToWipe, toWipe, unlistCopy, wipeOwners } from "./keptRecord";
import { kvDropPerson } from "./kv";
import { letGoOfPerson } from "./person";

/** How long a sign-out waits for a copy another tab holds open; then it signs out and the next Docs start finishes. */
export const WIPE_WAIT_MS = 1_500;

const COPY = "omega-docs:";
/** Per-person keys (`<base><person>`, or followed by `.` or `:`): Docs' and the editor's (docs-editor, Nov 14). */
const PERSON_BASES = [
  "omz.docs.last.v2.",
  "omz.docs.space.v2.",
  "omz.docs.tree-open.v2.",
  "omz.docs.searches.v2.",
  "omz.docs.rail.v1.",
  "omz.docs.reserve.v2.",
  "omz.docs.recent.v2.",
];
/** Keys kept for whoever used the computer before they were per person: removed whole. */
const SHARED_KEYS = ["omz.docs.reserve.v1", "os-docs:recent-people", "os-docs:recent-pages", "os-docs:recent-emoji", "omz.docs.last.v1", "omz.docs.space.v1"];
const RECOVER = "omz.docs.recover.v1:";

/** The dialog's line: pages whose changes the server hasn't confirmed (they stay on this computer). */
export function unsentWords(owner: string): string | null {
  const n = keptPages(owner).length;
  if (!n) return null;
  return `${n === 1 ? "1 page in Docs has" : `${n} pages in Docs have`} changes that aren't saved yet. Cancel to stay signed in and send them. If you sign out, they stay on this computer until you're back.`;
}

export interface Forgotten {
  removed: string[];
  kept: string[];
  later: string[];
}

/** An explicit web sign-out of `owner`: let go of what Docs holds, then remove what is known confirmed. */
export async function forgetPerson(owner: string, waitMs = WIPE_WAIT_MS): Promise<Forgotten> {
  letGoOfPerson();
  const pages = await copiesOf(owner);
  const kept = pages.filter((p) => !removable(owner, p));
  const gone = pages.filter((p) => removable(owner, p));
  const results = await Promise.all(gone.map((p) => deleteCopy(`${COPY}${owner}:${p}`, waitMs).then((ok) => [p, ok] as const)));
  const removed = results.filter(([, ok]) => ok).map(([p]) => p);
  const later = results.filter(([, ok]) => !ok).map(([p]) => p);
  removed.forEach((p) => copyRemoved(owner, p));
  setToWipe(owner, [...new Set([...toWipe(owner), ...later])]);
  await kvDropPerson(owner);
  dropPersonKeys(owner);
  return { removed, kept, later };
}

/** At Docs start: copies a sign-out couldn't delete (another tab held them). The person back on this computer
 *  keeps theirs; anyone else's are removed if still known confirmed. */
export async function finishWipes(current: string | null, waitMs = WIPE_WAIT_MS): Promise<void> {
  for (const owner of wipeOwners()) {
    if (owner === current) {
      setToWipe(owner, []);
      continue;
    }
    const pages = toWipe(owner).filter((p) => removable(owner, p));
    const done = await Promise.all(pages.map((p) => deleteCopy(`${COPY}${owner}:${p}`, waitMs).then((ok) => (ok && copyRemoved(owner, p), ok))));
    setToWipe(owner, pages.filter((_, i) => !done[i]));
  }
}

/** Only a copy with the saved mark and no kept record (an unreadable one counts as there): never on "don't know". */
const removable = (owner: string, pageId: string) => readSaved(owner, pageId) && !keptExists(owner, pageId);

/** This person's copies: the list kept as they were made, and the browser's own list where it has one. */
async function copiesOf(owner: string): Promise<string[]> {
  const prefix = `${COPY}${owner}:`;
  const fromBrowser = await databaseNames().catch(() => [] as string[]);
  const named = fromBrowser.filter((n) => n.startsWith(prefix)).map((n) => n.slice(prefix.length));
  return [...new Set([...listedCopies(owner), ...named])];
}

async function databaseNames(): Promise<string[]> {
  const idb = typeof indexedDB === "undefined" ? null : (indexedDB as IDBFactory & { databases?: () => Promise<{ name?: string }[]> });
  if (!idb?.databases) return [];
  return (await idb.databases()).map((d) => d.name ?? "").filter(Boolean);
}

/** Delete one database; false when it is still blocked (another tab has it open) after `waitMs`, or failed. */
function deleteCopy(name: string, waitMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => settled || ((settled = true), clearTimeout(timer), resolve(ok));
    const timer = setTimeout(() => done(false), waitMs);
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => done(true);
      // oxlint-disable-next-line unicorn/prefer-add-event-listener -- same style as onsuccess; the tests stand in for this request with on* handlers only
      req.onerror = () => done(false);
    } catch {
      done(false);
    }
  });
}

function copyRemoved(owner: string, pageId: string) {
  unlistCopy(owner, pageId);
  dropSaved(owner, pageId);
  dropEpoch(owner, pageId);
  removeKeys((k) => k === `${RECOVER}${owner}:${pageId}` || k === `${RECOVER}${encodeURIComponent(owner)}:${pageId}`);
}

function dropPersonKeys(owner: string) {
  const ids = [...new Set([owner, encodeURIComponent(owner)])];
  const mine = (k: string) => PERSON_BASES.some((b) => ids.some((id) => k === b + id || k.startsWith(`${b}${id}.`) || k.startsWith(`${b}${id}:`)));
  removeKeys((k) => mine(k) || SHARED_KEYS.includes(k));
}

function removeKeys(match: (k: string) => boolean) {
  try {
    const all = Object.keys(localStorage);
    for (const k of all) if (match(k)) localStorage.removeItem(k);
  } catch {
    // Storage off: nothing kept either.
  }
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
