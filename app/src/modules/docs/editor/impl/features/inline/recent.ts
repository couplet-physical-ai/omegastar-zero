// "Recent first" lists (people mentioned, pages linked, emoji used), kept per person on this computer: nothing is
// read or kept until the editor names its user. Storage failures are ignored.
const BASE = "omz.docs.recent.v2.";
/** Shared keys of older versions: these lists, and views/reserve.ts's heights. */
const OLD = [...["people", "pages", "emoji"].map((n) => `os-docs:recent-${n}`), "omz.docs.reserve.v1"];
let who: string | null = null;

/** Whose lists are read and kept (the editor's user); the shared keys of older versions are dropped. */
export function recentFor(person: string | undefined): void {
  if (!person || person === who) return;
  who = person;
  try {
    for (const k of OLD) localStorage.removeItem(k);
  } catch {
    /* storage blocked: nothing was kept either */
  }
}

export function readRecent<T>(name: string, valid: (x: unknown) => x is T): T[] {
  if (!who) return [];
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(`${BASE}${who}.${name}`) ?? "[]");
    return Array.isArray(raw) ? raw.filter(valid) : [];
  } catch {
    return [];
  }
}

export function pushRecent<T>(name: string, item: T, id: (x: T) => string, valid: (x: unknown) => x is T, max = 8): void {
  if (!who) return;
  const list = [item, ...readRecent(name, valid).filter((x) => id(x) !== id(item))].slice(0, max);
  try {
    localStorage.setItem(`${BASE}${who}.${name}`, JSON.stringify(list));
  } catch {
    /* private mode or quota: recents are a nicety */
  }
}

export const hasStrings = (x: unknown, ...keys: string[]): boolean =>
  !!x && typeof x === "object" && keys.every((k) => typeof (x as Record<string, unknown>)[k] === "string");
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
