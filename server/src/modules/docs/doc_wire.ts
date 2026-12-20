/**
 * Documents cross worker threads as MessagePack (`msgpackr`), which costs less than cloning the object tree.
 * Nodes and marks are extensions. Attrs travel as MessagePack maps, read back as `Map`s and rebuilt with own
 * properties, because msgpackr's object reader renames a `__proto__` key. An `F64` travels as its 8 IEEE bytes
 * (msgpackr writes -0 as the integer 0) and a big integer (`JSON.rawJSON`) as its digits.
 *
 * Pure imports only; pool workers load this file. It exports helpers used by `blocking.ts`.
 * Task files import them here, which lets `blocking.ts` load task lists without an import cycle.
 */

import { Packr, Unpackr, addExtension } from "msgpackr";

import { F64 } from "../../core/worker.ts";
import { Doc, type JsonObject, Mark, Node } from "../../lib/docmodel/index.ts";

/** A big integer's digits on their way into the wire (`JSON.rawJSON` values have no class to key on). */
class Digits {
  constructor(readonly text: string) {}
}

addExtension({
  Class: F64,
  type: 1,
  pack: (f: F64) => {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setFloat64(0, f.value);
    return out;
  },
  unpack: (b: Uint8Array) => new F64(new DataView(b.buffer, b.byteOffset, 8).getFloat64(0)),
});
addExtension({ Class: Digits, type: 2, write: (d: Digits) => d.text, read: (text: string) => JSON.rawJSON(text) });
addExtension({
  Class: Mark,
  type: 4,
  write: (m: Mark) => [m.type, attrsMap(m.attrs)],
  read: ([type, attrs]: [string, Map<string, unknown> | null]) => new Mark(type, ownAttrs(attrs)),
});
// Registered last, so msgpackr tries it first: most values are nodes.
addExtension({
  Class: Node,
  type: 3,
  write: (n: Node) => [n.type, attrsMap(n.attrs), n.content, n.marks, n.text ?? null],
  read: ([type, attrs, content, marks, text]: [string, Map<string, unknown> | null, Node[], Mark[], string | null]) =>
    new Node(type, ownAttrs(attrs), content, marks, text ?? undefined),
});

const OPTIONS = { useRecords: false, mapsAsObjects: false } as const;
const unpackr = new Unpackr(OPTIONS);

function mapped(v: unknown): unknown {
  if (typeof v !== "object" || v === null || v instanceof F64) return v;
  if (JSON.isRawJSON(v)) return new Digits((v as { rawJSON: string }).rawJSON);
  if (Array.isArray(v)) return v.map(mapped);
  return new Map(Object.keys(v).map((k) => [k, mapped((v as Record<string, unknown>)[k])]));
}

function attrsMap(attrs: JsonObject): Map<string, unknown> | null {
  return Object.keys(attrs).length === 0 ? null : (mapped(attrs) as Map<string, unknown>);
}

function owned(v: unknown): unknown {
  if (v instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, item] of v as Map<string, unknown>) {
      Object.defineProperty(out, k, { value: owned(item), writable: true, enumerable: true, configurable: true });
    }
    return out;
  }
  return Array.isArray(v) ? v.map(owned) : v;
}

function ownAttrs(attrs: Map<string, unknown> | null): JsonObject {
  return attrs === null ? {} : (owned(attrs) as JsonObject);
}

/**
 * `doc` as bytes for the pool (see the file comment). The bytes own their whole buffer, so a task can transfer them.
 * A clone then copies only them. msgpackr packs into a larger buffer, which a shared `Packr` would keep.
 */
export function docWire(doc: Doc): Uint8Array {
  return new Uint8Array(new Packr(OPTIONS).pack(doc.root()));
}

/** The document [`docWire`] wrote, equal to the original (attrs `F64`s and big integers included). */
export function docFromWire(wire: Uint8Array): Doc {
  return new Doc(unpackr.unpack(wire) as Node);
}
