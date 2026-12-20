// The shape decisions of the v0.1 conversion that need no database: space keys, access levels, sibling order
// keys, trash roots and the order pages are written in.

import { Level } from "../caller.ts";
import { manyAfter } from "../moves/position.ts";

/** The longest team space key. */
const KEY_MAX = 16;

/**
 * The v0.2 team key for v0.1 key `old`, outside `taken`.
 * It keeps the letters and digits of `old`, upper-cased, starts with a letter and has 2 to 16 characters.
 * A taken key gets a numeric suffix: `eng-docs` is `ENGDOCS`, then `ENGDOCS2`.
 */
export function spaceKey(old: string, taken: ReadonlySet<string>): string {
  let base = "";
  for (const c of old) {
    if (/^[0-9A-Za-z]$/.test(c)) base += c.toUpperCase();
  }
  if (!/^[A-Z]/.test(base)) base = `S${base}`;
  while (base.length < 2) base += "X";
  base = base.slice(0, KEY_MAX);
  if (!taken.has(base)) return base;
  for (let n = 2; n <= 999_999; n++) {
    const suffix = String(n);
    const key = base.slice(0, KEY_MAX - suffix.length) + suffix;
    if (!taken.has(key)) return key;
  }
  return base;
}

/** The v0.2 level of a v0.1 member or group level: `read` views, anything else (`write`) edits. */
export function level(v1: string): Level {
  return v1 === "read" ? Level.View : Level.Edit;
}

/** `str::len()`: UTF-8 bytes. */
function utf8Len(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** A v0.1 group key as a `role:` principal, or `null` when it cannot be one. */
export function roleKey(group: string): string | null {
  const key = group.trim().toLowerCase();
  const ok = key !== "" && utf8Len(key) <= 255 && !/\s/.test(key);
  return ok ? `role:${key}` : null;
}

/** What the plan needs of one v0.1 page. */
export interface Shape {
  id: string;
  space_id: string;
  parent_id: string | null;
  position: number;
  trashed: boolean;
}

/** Where each page goes: its order key among its siblings and, when trashed, its trash root. */
export interface Placed {
  parent_id: string | null;
  position: string;
  trash_root: string | null;
}

/** `Uuid` order (byte order, which is the order of the lower-case hyphenated text). */
function cmpId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The key of a sibling group: its space and parent. */
function groupKey(space: string, up: string | null): string {
  return `${space}|${up ?? ""}`;
}

/**
 * Places every page and orders them so that a parent always comes before its children.
 * Siblings keep their v0.1 order (position, then id). A trashed page's trash root is its topmost trashed
 * ancestor, itself when its parent is not trashed. A parent that is missing or in another space is dropped.
 * A page caught in a parent cycle moves to the top level.
 */
export function place(pages: readonly Shape[]): [string[], Map<string, Placed>] {
  const byId = new Map<string, Shape>();
  for (const p of pages) byId.set(p.id, p);
  const parent = (p: Shape): string | null => {
    if (p.parent_id === null) return null;
    const up = byId.get(p.parent_id);
    return up !== undefined && up.space_id === p.space_id ? up.id : null;
  };
  const siblings = new Map<string, { space: string; up: string | null; group: Shape[] }>();
  for (const p of pages) {
    const up = parent(p);
    const k = groupKey(p.space_id, up);
    let entry = siblings.get(k);
    if (entry === undefined) {
      entry = { space: p.space_id, up, group: [] };
      siblings.set(k, entry);
    }
    entry.group.push(p);
  }
  const placed = new Map<string, Placed>();
  for (const { group } of siblings.values()) {
    group.sort((a, b) => (a.position !== b.position ? (a.position < b.position ? -1 : 1) : cmpId(a.id, b.id)));
    const keys = manyAfter(null, null, group.length);
    group.forEach((p, i) => {
      placed.set(p.id, { parent_id: parent(p), position: keys[i] as string, trash_root: null });
    });
  }
  const order: string[] = [];
  const queue: [string, string | null][] = [];
  const tops = [...siblings.values()]
    .filter((s) => s.up === null)
    .map((s): [string, string | null] => [s.space, null])
    .toSorted((a, b) => cmpId(a[0], b[0]));
  queue.push(...tops);
  const seen = new Set<string>();
  let head = 0;
  for (;;) {
    while (head < queue.length) {
      const [space, up] = queue[head++] as [string, string | null];
      for (const p of siblings.get(groupKey(space, up))?.group ?? []) {
        if (!seen.has(p.id)) {
          seen.add(p.id);
          order.push(p.id);
          queue.push([p.space_id, p.id]);
        }
      }
    }
    let cut: Shape | undefined;
    for (const p of pages) {
      if (seen.has(p.id)) continue;
      if (cut === undefined || cmpId(p.id, cut.id) < 0) cut = p;
    }
    if (cut === undefined) break;
    const at = placed.get(cut.id);
    if (at !== undefined) at.parent_id = null;
    seen.add(cut.id);
    order.push(cut.id);
    queue.push([cut.space_id, cut.id]);
  }
  for (const id of order) {
    if (byId.get(id)?.trashed !== true) continue;
    const up = placed.get(id)?.parent_id ?? null;
    let root: string = id;
    if (up !== null && byId.get(up)?.trashed === true) {
      root = placed.get(up)?.trash_root ?? id;
    }
    const at = placed.get(id);
    if (at !== undefined) at.trash_root = root;
  }
  return [order, placed];
}

/** `text` cut to at most `max` characters, `null` when nothing is left after trimming. */
export function bounded(text: string, max: number): string | null {
  const t = text.trim();
  return t === "" ? null : Array.from(t).slice(0, max).join("");
}
