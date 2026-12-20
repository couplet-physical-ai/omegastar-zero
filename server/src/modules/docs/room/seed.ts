/**
 * A page's first Yjs state, built from its stored `content_json` (a new or imported page). Code the blocking pool's
 * workers load too: it imports only docmodel and `yjs`.
 */

import * as Y from "yjs";

import { Doc, FRAGMENT, Mark, Node, readFull, repair, writeY } from "../../../lib/docmodel/index.ts";
import type { JsonObject } from "../../../lib/docmodel/index.ts";

import { newDoc } from "./ydoc.ts";

/** Stored content as a document; content from an older schema is repaired, never refused. */
export function lenient(json: unknown): Doc {
  const node = nodeOf(json);
  return node === null ? Doc.empty() : repair(node);
}

// `serde_json::from_value::<Node>`: a map (unknown keys ignored) or a sequence in field order (serde's derive takes
// both; docmodel's `nodeFromJson` only maps); null when it fails.
function nodeOf(v: unknown): Node | null {
  const fields = structFields(v, ["type", "attrs", "content", "marks", "text"]);
  if (fields === null) return null;
  const [kind, attrs, content, marks, text] = fields;
  if (typeof kind !== "string") return null;
  const a = mapOf(attrs);
  if (a === null) return null;
  const kids: Node[] = [];
  if (content !== undefined) {
    if (!Array.isArray(content)) return null;
    for (const c of content) {
      const n = nodeOf(c);
      if (n === null) return null;
      kids.push(n);
    }
  }
  const ms: Mark[] = [];
  if (marks !== undefined) {
    if (!Array.isArray(marks)) return null;
    for (const m of marks) {
      const mf = structFields(m, ["type", "attrs"]);
      if (mf === null || typeof mf[0] !== "string") return null;
      const ma = mapOf(mf[1]);
      if (ma === null) return null;
      ms.push(new Mark(mf[0], ma));
    }
  }
  if (text !== undefined && text !== null && typeof text !== "string") return null;
  return new Node(kind, a, kids, ms, typeof text === "string" ? text : undefined);
}

// The fields of a serde struct read from a JSON value (`undefined` = absent, `default` applies). Null when the value
// is neither a map nor a sequence. Null too when a sequence is too long or misses the first (required) field.
function structFields(v: unknown, names: string[]): unknown[] | null {
  if (Array.isArray(v)) {
    if (v.length > names.length || v.length === 0) return null;
    return names.map((_, i) => v[i]);
  }
  if (typeof v === "object" && v !== null) {
    const o = v as Record<string, unknown>;
    if (!Object.hasOwn(o, names[0] ?? "")) return null;
    return names.map((n) => (Object.hasOwn(o, n) ? o[n] : undefined));
  }
  return null;
}

// A `#[serde(default)] Map<String, Value>`: absent is empty, anything but an object fails.
function mapOf(v: unknown): JsonObject | null {
  if (v === undefined) return {};
  if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as JsonObject;
  return null;
}

/** A full Yjs update holding `doc` in the `default` fragment. */
export function initialState(doc: Doc): Uint8Array {
  return seeded(doc)[0];
}

/** A new page's first Yjs state and the document as a read of that state shows it (block ids included). */
export function seeded(doc: Doc): [Uint8Array, Doc] {
  const ydoc = newDoc();
  const frag = ydoc.getXmlFragment(FRAGMENT);
  ydoc.transact(() => {
    writeY(frag, doc);
  });
  const read = readFull(frag).doc;
  return [Y.encodeStateAsUpdate(ydoc), read];
}

