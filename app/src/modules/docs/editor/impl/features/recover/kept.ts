// Notices outlive a reload: kept on this computer per (person, page) until dismissed, shared with that person's other
// tabs on the page, never shown to another person. Nothing else in the page holds this text.
import type { Unplaced } from "./store";

export const KEPT_PREFIX = "omz.docs.recover.v1:";
export const keptKey = (person: string, page: string) => `${KEPT_PREFIX}${encodeURIComponent(person)}:${encodeURIComponent(page)}`;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

const isItem = (x: unknown): x is Unplaced => {
  const o = x as Unplaced | null;
  return !!o && typeof o.id === "number" && typeof o.text === "string" && typeof o.doubt === "boolean" && typeof o.where === "string";
};

export function readKept(key: string): Unplaced[] {
  try {
    const raw: unknown = JSON.parse(storage()?.getItem(key) ?? "[]");
    return Array.isArray(raw) ? raw.filter(isItem).map(({ id, text, doubt, where }) => ({ id, text, doubt, where })) : [];
  } catch {
    return [];
  }
}

/** False when this computer cannot keep them (private mode, a full quota): the notice then says to copy now. */
export function writeKept(key: string, items: readonly Unplaced[]): boolean {
  const s = storage();
  if (!s) return false;
  try {
    if (items.length) s.setItem(key, JSON.stringify(items));
    else s.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** Calls `fn` when another tab changed the kept notices under `key`. */
export function onKeptChange(key: string, fn: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const on = (e: StorageEvent) => void (e.key === key && fn());
  window.addEventListener("storage", on);
  return () => window.removeEventListener("storage", on);
}
