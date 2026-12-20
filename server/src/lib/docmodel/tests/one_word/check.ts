// A one-word write-back may change only the token's characters in its text run. All other Yjs items stay the same.
// Sticky indexes track characters by item, as comment anchors do.
import * as Y from "yjs";
import { cmpStr } from "../../json.ts";
import { TOKEN } from "./pages.ts";

/** One element (its tag) or text run (`#text`) of the page, in document order. */
export interface Item {
  tag: string;
  id: string;
  path: string;
  depth: number;
}

/** The page's Yjs identity before or after a write. */
export class Shot {
  items: Item[] = [];
  /** The element holding the token's text run (an index into `items`). */
  edited: number | undefined = undefined;
  /** A checked character's item, whether the edit may delete it (the token), and its text run. */
  chars: [Y.ID, boolean, number][] = [];

  constructor(readonly snap: Y.Snapshot) {}
}

/** Where the walk stands: the item index of the parent element and the walk's depth. */
interface At {
  parent: number | undefined;
  depth: number;
  path: string;
}

export function shot(y: Y.Doc, f: Y.XmlFragment, utf16: boolean): Shot {
  const s = new Shot(Y.snapshot(y));
  walk(f, { parent: undefined, depth: 0, path: "" }, utf16, s);
  return s;
}

function walk(parent: Y.XmlFragment, at: At, utf16: boolean, s: Shot): void {
  parent.toArray().forEach((c, k) => {
    const path = `${at.path}/${k}`;
    const item = (tag: string, id: string): Item => ({ tag, id, path, depth: at.depth });
    if (c instanceof Y.XmlElement) {
      s.items.push(item(c.nodeName, itemOf(c)));
      walk(c, { parent: s.items.length - 1, depth: at.depth + 1, path }, utf16, s);
    } else if (c instanceof Y.XmlText) {
      s.items.push(item("#text", itemOf(c)));
      chars(c, utf16, at.parent, s);
    }
  });
}

function itemOf(b: Y.XmlElement | Y.XmlText): string {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- yjs internal: the item an XML type sits on
  const it = b._item;
  return it === null ? "root" : `${it.id.client}:${it.id.clock}`;
}

/** The plain text of a run (y-prosemirror runs hold only strings). */
function plain(t: Y.XmlText): string {
  const out: string[] = [];
  for (const d of t.toDelta() as { insert: unknown }[]) if (typeof d.insert === "string") out.push(d.insert);
  return out.join("");
}

function isAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

/**
 * Records each character's item. In a byte-offset doc a sticky index counts bytes against a UTF-16 clock, so only
 * ASCII runs are checked there (where a byte index equals the UTF-16 index yjs takes).
 */
function chars(t: Y.XmlText, utf16: boolean, parent: number | undefined, s: Shot): void {
  const text = plain(t);
  if (!utf16 && !isAscii(text)) return;
  const b = text.indexOf(TOKEN);
  const token = b < 0 ? undefined : ([b, b + TOKEN.length] as const);
  if (token !== undefined) s.edited = parent;
  const run = s.items.length - 1;
  let at = 0;
  for (const ch of text) {
    const id = Y.createRelativePositionFromTypeIndex(t, at, 0).item;
    if (id !== null) {
      s.chars.push([id, token !== undefined && at >= token[0] && at < token[1], run]);
    }
    at += ch.length;
  }
}

/** One outermost item the write did not keep, and where it stands relative to the edited textblock. */
export interface Lost {
  tag: string;
  place: string;
  path: string;
}

/** Items present in `before` but absent from `after`, outermost only (their content goes with them). */
export function lost(before: Shot, after: Shot): Lost[] {
  const kept = new Set(after.items.map((i) => i.id));
  const edited = before.edited === undefined ? undefined : before.items[before.edited];
  const out: Lost[] = [];
  let below: number | undefined;
  for (const it of before.items) {
    if (below !== undefined && it.depth > below) continue;
    below = undefined;
    if (!kept.has(it.id)) {
      out.push({ tag: it.tag, place: place(it, edited), path: it.path });
      below = it.depth;
    }
  }
  return out;
}

function place(it: Item, edited: Item | undefined): string {
  if (edited === undefined) return "other";
  if (edited.path === it.path) return "edited block";
  if (it.path.startsWith(`${edited.path}/`)) return "in edited block";
  if (edited.path.startsWith(`${it.path}/`)) return "ancestor";
  return "other";
}

/** Characters deleted by the write other than the token's (`items` of `before` name their runs). */
export function deletedChars(before: Shot, after: Shot): string[] {
  const gone = (id: Y.ID): boolean => Y.isDeleted(after.snap.ds, id) && !Y.isDeleted(before.snap.ds, id);
  const runs = new Set<number>();
  for (const [id, token, run] of before.chars) if (!token && gone(id)) runs.add(run);
  const out: string[] = [];
  for (const r of runs) {
    const it = before.items[r];
    if (it !== undefined) out.push(`characters deleted and rewritten in the text run at ${it.path}`);
  }
  out.sort(cmpStr);
  return out;
}

/** The whole Yjs state, to tell that a write changed nothing. */
export function state(y: Y.Doc): Uint8Array {
  return Y.encodeStateAsUpdate(y);
}
