/**
 * The derived columns of one read of a page (`derive.rs`'s `Derived`, `headings`, `damaged`) and its link rows.
 * The blocking pool's workers load this code too, so it imports only docmodel and core's worker barrel.
 */

import { compareUtf8, parseUuid } from "../../core/worker.ts";
import {
  type Damage,
  type Doc,
  type Json,
  type PageRead,
  type Refs,
  outline as docOutline,
  toText,
} from "../../lib/docmodel/index.ts";

/** A heading in the outline (`#h-<block_id>`). */
export interface Heading {
  block_id: string;
  level: number;
  text: string;
}

/** The headings of `doc` that carry an id. */
export function headings(doc: Doc): Heading[] {
  const out: Heading[] = [];
  for (const h of docOutline(doc)) {
    const blockId = h.blockId ?? h.id;
    if (blockId === null || blockId === undefined) continue;
    out.push({ block_id: blockId, level: h.level, text: h.text });
  }
  return out;
}

/** An element a read could not show faithfully. */
export interface DamagedBlock {
  block_id: string | null;
  handle: string;
  /** unreadable | lossy | unknown */
  kind: string;
  reason: string;
  /** Absent when none (`skip_serializing_if`). */
  tag?: string;
  /** Absent when none (`skip_serializing_if`). */
  in_block?: string;
}

/** What `docs_pages.damage` holds: the damaged elements and how many elements were not read as themselves. */
export interface Damaged {
  blocks: DamagedBlock[];
  elements: number;
}

/** `Damaged::default()`. */
export const Damaged = {
  default(): Damaged {
    return { blocks: [], elements: 0 };
  },
} as const;

function one(kind: string, [id, why]: [string, string]): DamagedBlock {
  return { block_id: id, handle: id, kind, reason: why };
}

// A BTreeMap's iteration order: keys in byte order.
function sorted(m: ReadonlyMap<string, string>): [string, string][] {
  return [...m.entries()].toSorted(([a], [b]) => compareUtf8(a, b));
}

/** The damaged elements of a read: unreadable blocks, then lossy ones (each in id order), then unknown elements. */
export function damaged(d: Damage): Damaged {
  const unknown = d.unknown.map((u): DamagedBlock => {
    const block: DamagedBlock = {
      block_id: u.blockId ?? null,
      handle: u.handle,
      kind: "unknown",
      reason: `unknown \`${u.tag}\` element`,
      tag: u.tag,
    };
    if (u.inBlock !== undefined && u.inBlock !== null) block.in_block = u.inBlock;
    return block;
  });
  const blocks = [
    ...sorted(d.unreadable).map((e) => one("unreadable", e)),
    ...sorted(d.lossy).map((e) => one("lossy", e)),
    ...unknown,
  ];
  return { blocks, elements: d.elements };
}

/** The derived columns of one read. */
export class Derived {
  constructor(
    readonly doc: Doc,
    readonly json: Json,
    readonly text: string,
    readonly outline: Heading[],
    readonly damage: Damaged,
  ) {}

  static of(read: PageRead): Derived {
    const doc = read.doc;
    const [json, text] = [doc.toJson(), toText(doc)];
    return new Derived(doc, json, text, headings(doc), damaged(read.damage));
  }
}

/** Importer placeholders (`unresolved.invalid` links, `00000000-0000-8000-8000-` ids) never become rows. */
export const PLACEHOLDER_ID_PREFIX = "00000000-0000-8000-8000-";
const PLACEHOLDER_HOST = "unresolved.invalid";
/** Longest link target kept as a row (in UTF-8 bytes, as Rust's `str::len`). */
export const MAX_TARGET_CHARS = 2100;

/** A link row: `(target, kind, to_page)`. */
export type LinkRow = [string, string, string | null];

/** `(target, kind, to_page)` rows for a page's references, placeholders skipped. */
export function linkRows(r: Refs): LinkRow[] {
  const pages: LinkRow[] = [];
  for (const raw of r.pageIds) {
    if (raw.startsWith(PLACEHOLDER_ID_PREFIX)) continue;
    const id = parseUuid(raw);
    if (typeof id !== "string") continue;
    pages.push([`page:${id}`, "page", id]);
  }
  const urls: LinkRow[] = r.links.filter((u) => !isPlaceholderUrl(u)).map((u) => [`url:${u}`, "url", null]);
  const entities: LinkRow[] = r.entities.map((e) => [`entity:${e}`, "entity", null]);
  return [...pages, ...urls, ...entities].filter(([t]) => Buffer.byteLength(t, "utf8") <= MAX_TARGET_CHARS);
}

export function isPlaceholderUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  if (host === "") return false;
  const h = host.toLowerCase();
  return h === PLACEHOLDER_HOST || h.endsWith(".unresolved.invalid");
}
