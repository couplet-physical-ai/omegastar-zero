// Yjs helpers load a document as a page and record the item ids for each block. Tests check that writing a rebase
// result preserves the typist's items.
import * as Y from "yjs";
import { type Doc, FRAGMENT, readY, writeY } from "../../index.ts";
import type { Json } from "../../index.ts";

/** yrs `format!("{:?}", branch.id())`: the type's item id (or its root name). Only compared with itself. */
export function yid(t: Y.AbstractType<any>): string {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- yjs internal: the item an XML type sits on
  const item = t._item;
  return item === null ? "root" : `<${item.id.client}#${item.id.clock}>`;
}

export class Page {
  y: Y.Doc;
  f: Y.XmlFragment;

  constructor() {
    this.y = new Y.Doc();
    this.f = this.y.getXmlFragment(FRAGMENT);
  }

  static new(): Page {
    return new Page();
  }

  static load(doc: Doc): Page {
    const p = new Page();
    p.write(doc);
    return p;
  }

  /** `writeY` in its own transaction. */
  write(doc: Doc): void {
    this.y.transact(() => writeY(this.f, doc));
  }

  read(): Doc {
    return readY(this.f);
  }

  /** Block id → its element's Yjs id and its text runs (id and string), at any depth. */
  items(): Map<string, string> {
    const out = new Map<string, string>();
    for (const c of this.f.toArray()) walk(c, out);
    return out;
  }

  /** The page as an interop case for y-tiptap's accept batch. */
  case(): Json {
    const update = Y.encodeStateAsUpdate(this.y);
    const read = readY(this.f);
    return { updates: [Buffer.from(update).toString("base64")], expected: read.toJson() };
  }
}

function walk(n: Y.XmlElement | Y.XmlText | Y.XmlHook, out: Map<string, string>): void {
  if (!(n instanceof Y.XmlElement)) return;
  const sig: string[] = [yid(n)];
  for (const c of n.toArray()) {
    if (c instanceof Y.XmlText) sig.push(`|${yid(c)}${JSON.stringify(c.toString())}`);
    walk(c, out);
  }
  const id: unknown = n.getAttribute("blockId");
  if (id !== undefined) out.set(String(id), sig.join(""));
}
