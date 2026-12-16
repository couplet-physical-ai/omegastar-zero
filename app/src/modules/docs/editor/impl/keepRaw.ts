// y-sync writes the editor's attrs back to Yjs whenever the person edits that node or text block. Where the editor
// only holds the sanitized form of a peer's invalid value, the raw value stays: only an edit of that attr replaces it.
import * as Y from "yjs";
import { ProsemirrorBinding } from "@tiptap/y-tiptap";
import { markAttrs, nodeAttrs } from "../../schema/check";

type Attrs = Record<string, unknown>;
type Op = { retain?: number; insert?: unknown; attributes?: Attrs };

const isObj = (v: unknown): v is Attrs => typeof v === "object" && v !== null;
const sameAttrs = (a: Attrs, b: Attrs) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => a[k] === b[k]);
const own = (o: Attrs, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);
/** Equal attr values: primitives, or the clamped integer arrays (colwidth) item by item. */
const same = (a: unknown, b: unknown) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]));

/** Writing `next` over `el`'s `key` would only restate the sanitizer's verdict on the value a peer wrote. */
export function restatesNode(el: Y.XmlElement, key: string, next: unknown): boolean {
  const raw: unknown = el.getAttribute(key);
  if (raw === undefined) return false;
  const clean = nodeAttrs(el.nodeName, { [key]: raw });
  return Object.hasOwn(clean, key) && clean[key] !== raw && same(clean[key], next ?? null);
}

function restatesMark(name: string, raw: unknown, next: unknown): boolean {
  const clean = markAttrs(name, raw);
  return isObj(next) && clean !== raw && sameAttrs(clean, next);
}

/** `next` formatting with each mark the editor only sanitized put back to the raw attrs the Y run holds. */
function keepMarks(next: Attrs | undefined, raw: Attrs | undefined): Attrs | undefined {
  if (!next || !raw) return next;
  let out = next;
  for (const k of Object.keys(next)) if (own(raw, k) !== undefined && restatesMark(k, own(raw, k), next[k])) out = { ...out, [k]: own(raw, k) };
  return out;
}

const runLength = (r: Op) => (typeof r.insert === "string" ? r.insert.length : 1);

/** y-sync's format pass (one retain per editor text run), cut at the Y runs so each piece keeps its raw marks. */
export function keepRawFormats(ops: Op[], runs: Op[]): Op[] {
  const out: Op[] = [];
  let ri = 0;
  let used = 0;
  for (const op of ops) {
    let left = op.retain ?? 0;
    while (left > 0 && ri < runs.length) {
      const n = Math.min(left, runLength(runs[ri]!) - used);
      out.push({ retain: n, attributes: keepMarks(op.attributes, runs[ri]!.attributes) });
      left -= n;
      used += n;
      if (used === runLength(runs[ri]!)) [ri, used] = [ri + 1, 0];
    }
    if (left > 0) out.push({ ...op, retain: left });
  }
  return out;
}

const isFormatPass = (ops: Op[]) => ops.length > 0 && ops.every((o) => o.retain !== undefined && o.insert === undefined);

type Fn = (this: unknown, ...args: unknown[]) => unknown;
type Protos = Record<string, Fn>;

/** Replaces `proto[name]` with `fn(original)`; the returned function puts the original back exactly. */
function swap(proto: Protos, name: string, fn: (orig: Fn) => Fn): () => void {
  const isOwn = Object.hasOwn(proto, name);
  const orig = proto[name];
  proto[name] = fn(orig!);
  return () => void (isOwn ? (proto[name] = orig!) : Reflect.deleteProperty(proto, name));
}

const setAttr = (orig: Fn): Fn =>
  function (this: unknown, key, v) {
    if (!restatesNode(this as Y.XmlElement, key as string, v)) orig.call(this, key, v);
  };
const removeAttr = (orig: Fn): Fn =>
  function (this: unknown, key) {
    if (!restatesNode(this as Y.XmlElement, key as string, null)) orig.call(this, key);
  };
const applyDelta = (orig: Fn): Fn =>
  function (this: unknown, ops, o) {
    const keep = isFormatPass(ops as Op[]) ? keepRawFormats(ops as Op[], (this as Y.XmlText).toDelta()) : ops;
    orig.call(this, keep, o);
  };

/** Runs y-sync's synchronous diff with the three Y writes it uses filtered (never across an await). */
function filtered(run: () => void): void {
  const el = Y.XmlElement.prototype as unknown as Protos;
  const undo = [swap(el, "setAttribute", setAttr), swap(el, "removeAttribute", removeAttr), swap(Y.XmlText.prototype as unknown as Protos, "applyDelta", applyDelta)];
  try {
    run();
  } finally {
    undo.forEach((u) => u());
  }
}

let installed = false;
let bypass = 0;

/** Runs `fn` with y-sync writing unfiltered: the reference binding of keepRaw.diff.test.ts. */
export function unfiltered<T>(fn: () => T): T {
  bypass += 1;
  try {
    return fn();
  } finally {
    bypass -= 1;
  }
}

/** Once: every y-sync binding writes the editor's doc to Yjs through `filtered`. */
export function keepRawOnSync(): void {
  if (installed) return;
  installed = true;
  const proto = ProsemirrorBinding.prototype as unknown as { _prosemirrorChanged(doc: unknown): void };
  // oxlint-disable-next-line eslint/no-underscore-dangle -- the y-prosemirror method this wraps is private
  const changed = proto._prosemirrorChanged;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- the y-prosemirror method this wraps is private
  proto._prosemirrorChanged = function (this: unknown, doc: unknown) {
    if (bypass) changed.call(this, doc);
    else filtered(() => changed.call(this, doc));
  };
}
