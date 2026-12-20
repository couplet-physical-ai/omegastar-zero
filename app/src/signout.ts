// What an explicit sign-out removes from this browser before the window starts over.
// The reload empties memory. What a person left in browser storage outlives it, so it goes here:
// - this tab's session storage: form drafts (what they typed and did not save), the builder's new-API draft;
// - the people they picked lately, which pickers offer to the next person;
// - plugin storage, which plugins keep without telling whose it is;
// - the Tasks project they had open;
// - on the web, their Docs copies with nothing unsent (a shared computer), as Docs' own sign-out rule says.
// Device settings stay: theme, the per-person sidebar state, push and vault device ids, update notices.

/**
 * The id of the person this device last showed. A different person who signs in finds none of the last one's data.
 * That covers a session that ended without a sign-out, another tab signing someone else in,
 * and another server in the desktop and iPhone apps. An explicit sign-out removes the key.
 */
export const PERSON_KEY = "omz.person";

/** localStorage keys that hold the signed-in person's data under no person id. */
const PERSON_KEYS = ["omz.people.recent", "omz.tasks.lastProject"];
/** localStorage key prefixes of the same kind. */
const PERSON_PREFIXES = ["omz.plugin."];

function keys(storage: Storage): string[] {
  const out: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key !== null) out.push(key);
  }
  return out;
}

/** Removes the person's data from browser storage. Each part that fails is skipped; the sign-out goes on. */
export function forgetBrowserData(local: Storage | null, session: Storage | null): void {
  try {
    session?.clear();
  } catch {
    // Storage that cannot be reached holds nothing to remove.
  }
  if (local === null) return;
  try {
    for (const key of keys(local)) {
      if (key === PERSON_KEY || PERSON_KEYS.includes(key) || PERSON_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        local.removeItem(key);
      }
    }
  } catch {
    // As above.
  }
}

function reach(name: "localStorage" | "sessionStorage"): Storage | null {
  try {
    return typeof window === "undefined" ? null : window[name];
  } catch {
    return null;
  }
}

/**
 * Everything an explicit sign-out removes before the reload. `person` is the id of who signs out.
 * Docs copies go on the web only: the desktop app runs in the person's own OS account.
 */
export async function forgetOnSignOut(person: string, web: boolean): Promise<void> {
  forgetBrowserData(reach("localStorage"), reach("sessionStorage"));
  if (!web) return;
  try {
    const docs = await import("./modules/docs/data/signOut");
    await docs.forgetPerson(person);
  } catch {
    // A copy Docs could not remove now is removed by the next Docs start (finishWipes).
  }
}

/**
 * Runs when the app opens for `person`. When this device last showed someone else, that person's browser data goes
 * first, as their sign-out would have removed it; then `person` is remembered. A change of the remembered person
 * also tells this browser's other tabs (see `watchPerson`).
 */
export async function claimDevice(person: string, web: boolean): Promise<void> {
  const local = reach("localStorage");
  let last: string | null = null;
  try {
    last = local?.getItem(PERSON_KEY) ?? null;
  } catch {
    last = null;
  }
  if (last !== null && last !== person) await forgetOnSignOut(last, web);
  try {
    local?.setItem(PERSON_KEY, person);
  } catch {
    // A device that keeps no storage has nothing of anyone's to hand over.
  }
}

/** What `watchPerson` needs from the app: who the server says is signed in now, and how to start over. */
export interface PersonWatch {
  /** The signed-in person's id; `null` when the server says nobody is signed in (401). Throws on other failures. */
  whoIsIn(): Promise<string | null>;
  /** Starts the window over (the app's `freshWindow.start`). */
  startOver(): void;
}

/** How long after a check the next focus checks again. */
export const PERSON_CHECK_MS = 10_000;

/**
 * Keeps this window with the person it was built for. The window starts over in two cases.
 * Another tab signs someone else in or signs out, so the remembered person changes.
 * Or the app comes back to the front and the server says someone else, or nobody, is signed in now.
 * Answers the function that stops watching.
 */
export function watchPerson(person: string, watch: PersonWatch, now: () => number = Date.now): () => void {
  if (typeof window === "undefined") return () => undefined;
  let gone = false;
  let last = 0;
  const leave = () => {
    if (gone) return;
    gone = true;
    watch.startOver();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === PERSON_KEY && event.newValue !== person) leave();
  };
  const check = () => {
    if (gone || document.visibilityState === "hidden" || now() - last < PERSON_CHECK_MS) return;
    last = now();
    watch.whoIsIn().then(
      (current) => {
        if (current !== person) leave();
      },
      () => undefined,
    );
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener("focus", check);
  document.addEventListener("visibilitychange", check);
  return () => {
    gone = true;
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("focus", check);
    document.removeEventListener("visibilitychange", check);
  };
}
