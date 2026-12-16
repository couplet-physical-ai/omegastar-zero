// Remembers the rendered height of lazy block output (math, diagrams, cards, includes) so the next paint reserves
// it. Per person (its source hashes could confirm a guess of what someone read): nothing is read or kept without one.
const BASE = "omz.docs.reserve.v2.";
const MAX = 300;
let who: string | null = null;
let table: Record<string, number> | null = null;

/** Whose heights are read and kept (DocStatic's `person`, the editor's user; none given = unchanged). The shared
 * v1 table of older versions is dropped by the editor (inline/recent.ts). */
export function reserveFor(person: string | undefined): void {
  if (person && person !== who) [who, table] = [person, null];
}

function load(): Record<string, number> {
  if (table) return table;
  try {
    const v: unknown = who && JSON.parse(localStorage.getItem(BASE + who) || "{}");
    table = v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    table = {};
  }
  return table;
}

/** FNV-1a: a short stable key for a source string. */
export function sourceKey(kind: string, source: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < source.length; i += 1) {
    h ^= source.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${kind}:${(h >>> 0).toString(36)}:${source.length}`;
}

export function reservedHeight(key: string): number | undefined {
  return load()[key];
}

export function rememberHeight(key: string, px: number): void {
  const t = load();
  if (!who || !(px > 0) || t[key] === Math.round(px)) return;
  delete t[key];
  t[key] = Math.round(px);
  const keys = Object.keys(t);
  for (let i = 0; i < keys.length - MAX; i += 1) delete t[keys[i]!];
  try {
    localStorage.setItem(BASE + who, JSON.stringify(t));
  } catch {
    /* storage full or blocked: reservations are an optimisation only */
  }
}
