// Each case writes a valid document to Yjs, then applies a block-op or whole-page JSON, Markdown, or HTML edit.
// It compares the read with the model, checks schema validity, and verifies item identity for retained ids.
import * as Y from "yjs";
import {
  type BlockOp,
  type Doc,
  FRAGMENT,
  HtmlOpts,
  MarkdownOpts,
  type Node,
  type OpError,
  SchemaError,
  applyOps,
  applyToDoc,
  fromHtml,
  fromHtmlOnto,
  fromMarkdown,
  fromMarkdownOnto,
  readFull,
  readY,
  toHtml,
  toMarkdownWith,
  validate,
  writeY,
} from "../../index.ts";
import * as json from "../../json.ts";
import type { Json } from "../../json.ts";
import { Gen, Rng } from "./generate.ts";
import { CaseError, attempt, attrString, bytesEq, elements, replaceFirst, showRes, stateVector } from "./mod.ts";
import { checkApplied, randomOps } from "./opsgen.ts";

export const EDITS = ["ops", "json", "markdown_onto", "html_onto", "markdown_fresh", "html_fresh"] as const;

export class Case {
  constructor(
    public y: Y.Doc,
    public frag: Y.XmlFragment,
  ) {}
}

/** blockId → [node type, parent element's Yjs item, Yjs item]. */
export type Items = Map<string, [string, string, string]>;

/**
 * A fresh Yjs doc and its page fragment. `utf16` picked yrs's `OffsetKind` in Rust; yjs only counts UTF-16 units,
 * and these cases feed no text offsets to Yjs themselves, so both kinds run the same here.
 */
export function ydoc(utf16: boolean): [Y.Doc, Y.XmlFragment] {
  void utf16;
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  return [y, frag];
}

/** `write_y(&mut y.transact_mut(), frag, doc)`. */
export function write(frag: Y.XmlFragment, doc: Doc): void {
  (frag.doc as Y.Doc).transact(() => writeY(frag, doc));
}

/** `apply_ops(&mut y.transact_mut(), frag, ops)`. */
export function apply(frag: Y.XmlFragment, ops: readonly BlockOp[]): ReturnType<typeof applyOps> {
  return (frag.doc as Y.Doc).transact(() => applyOps(frag, ops));
}

/** A generated document for `seed`, written to a fresh Yjs doc and read back exactly. */
export function start(seed: bigint): [Y.Doc, Y.XmlFragment, Doc] {
  const g = new Gen(seed, "b");
  let d0: Doc;
  try {
    d0 = validate(g.doc());
  } catch (e) {
    if (e instanceof SchemaError) throw new CaseError(`seed ${seed}: generator made an invalid doc: ${e}`);
    throw e;
  }
  const [y, frag] = ydoc(seed % 2n === 0n);
  write(frag, d0);
  const back = readY(frag);
  if (!back.eq(d0)) throw new CaseError(`seed ${seed}: the written doc does not read back\n${diff(d0, back)}`);
  return [y, frag, d0];
}

/** Runs case (`seed`, `edit`) and checks it; `undefined` when the ops were refused (checked to write nothing). */
export function run(seed: bigint, edit: number): Case | undefined {
  const [y, frag, d0] = start(seed);
  const before = items(frag);
  const rng = new Rng(seed ^ 0x5eedn);
  const expected = editDoc(y, frag, d0, edit, rng);
  if (expected === undefined) return undefined;
  const after = readY(frag);
  const tag = `seed ${seed} edit ${EDITS[edit]}`;
  const known = new Set(before.keys());
  if (!json.eq(canon(after, known), canon(expected, known))) {
    throw new CaseError(`${tag}: read_y after the write differs from the model\n${diff(expected, after)}`);
  }
  try {
    validate(after.toJson());
  } catch (e) {
    if (e instanceof SchemaError) throw new CaseError(`${tag}: the read does not validate: ${e}`);
    throw e;
  }
  const err = keptItems(before, items(frag), expected);
  if (err !== undefined) throw new CaseError(`${tag}: ${err}`);
  return new Case(y, frag);
}

function editDoc(y: Y.Doc, frag: Y.XmlFragment, d0: Doc, edit: number, rng: Rng): Doc | undefined {
  let next: Doc;
  switch (edit) {
    case 0:
      return opsCase(y, frag, d0, rng);
    case 1:
      next = modelEdit(d0, rng);
      break;
    case 2:
      next = fromMarkdownOnto(d0, touch(md(d0), rng));
      break;
    case 3:
      next = fromHtmlOnto(d0, touch(toHtml(d0, HtmlOpts.default()), rng));
      break;
    case 4:
      next = fromMarkdown(touch(md(d0), rng));
      break;
    default:
      next = fromHtml(touch(toHtml(d0, HtmlOpts.default()), rng));
  }
  write(frag, next);
  return next;
}

/** Rust `{ops:?}` for messages. */
export function showOps(ops: readonly BlockOp[]): string {
  return JSON.stringify(ops);
}

/** Random block ops through `apply_ops`, compared with the same ops on the model (`apply_to_doc`). */
function opsCase(y: Y.Doc, frag: Y.XmlFragment, d0: Doc, rng: Rng): Doc | undefined {
  const ops = randomOps(d0, rng);
  const read = readFull(frag);
  const model = attempt(() => applyToDoc(read.doc, read.aliases, ops));
  const sv = stateVector(y);
  const real = attempt(() => apply(frag, ops));
  if (!model.ok && !real.ok && sameError(model.err, real.err)) {
    const unchanged = bytesEq(stateVector(y), sv);
    if (unchanged) return undefined;
    throw new CaseError(`refused ops ${showOps(ops)} still wrote to Yjs`);
  }
  if (model.ok && real.ok) {
    const [doc, a] = model.value;
    const b = real.value;
    if (a.applied === b.applied && a.blockIds.length === b.blockIds.length) {
      checkApplied(read.doc, doc, ops, a);
      checkApplied(read.doc, readY(frag), ops, b);
      return doc;
    }
  }
  const shownModel = showRes(model, ([d, a]) => `(${json.stringify(d.toJson())}, ${JSON.stringify(a)})`);
  const shownReal = showRes(real, (a) => JSON.stringify(a));
  throw new CaseError(`ops ${showOps(ops)}: model ${shownModel} vs apply_ops ${shownReal}`);
}

/** Same error, ignoring `nearest` (it may list blocks the batch inserted with random ids). */
const strip = (e: OpError): Json => {
  let v: Json;
  try {
    v = e.toJSON();
  } catch {
    v = null;
  }
  if (json.isObject(v)) json.remove(v, "nearest");
  return v;
};

function sameError(a: OpError, b: OpError): boolean {
  return json.eq(strip(a), strip(b));
}

/** The document after random ops on the model only (a whole-document JSON write). */
function modelEdit(d0: Doc, rng: Rng): Doc {
  const ops = randomOps(d0, rng);
  const r = attempt(() => applyToDoc(d0, new Map(), ops));
  return r.ok ? r.value[0] : d0.clone();
}

function md(d: Doc): string {
  return toMarkdownWith(d, { ...MarkdownOpts.default(), blockIds: true });
}

/** Changes one generated word in a serialized document (markdown or HTML), if any occurs. */
function touch(src: string, rng: Rng): string {
  const words = ["alpha", "beta", "gamma", "omega", "Ship", "now"];
  const first = rng.below(words.length);
  for (let k = 0; k < words.length; k++) {
    const w = words[(first + k) % words.length] as string;
    if (src.includes(w)) return replaceFirst(src, w, `${w}${rng.below(90)}`);
  }
  return src;
}

/** blockId → (node type, parent element's Yjs item, Yjs item) for every element storing one. */
export function items(frag: Y.XmlFragment): Items {
  const out: Items = new Map();
  walk(frag, "doc", out);
  return out;
}

function walk(parent: Y.XmlFragment | Y.XmlElement, owner: string, out: Items): void {
  for (const e of elements(parent)) {
    const id = attrString(e, "blockId");
    const item = itemOf(e);
    if (id !== undefined && !out.has(id)) out.set(id, [e.nodeName, owner, item]);
    walk(e, item, out);
  }
}

/** `HashMap<String, (String, String, String)> ==`. */
export function itemsEq(a: Items | undefined, b: Items | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    const w = b.get(k);
    if (w === undefined || !tripleEq(v, w)) return false;
  }
  return true;
}

export function tripleEq(a: [string, string, string] | undefined, b: [string, string, string] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** Every block id that names a block before and after (same type, same parent element) names the same Yjs item. */
function keptItems(before: Items, after: Items, expected: Doc): string | undefined {
  for (const [id, [kind, parent, item]] of before) {
    const got = after.get(id);
    if (got === undefined) continue;
    const [k2, p2, i2] = got;
    if (expected.findBlock(id) !== undefined && k2 === kind && p2 === parent && i2 !== item) {
      return `block \`${id}\` (${kind}) kept its id but its Yjs element was recreated`;
    }
  }
  return undefined;
}

/** The document as JSON with ids not in `known` (drawn at random for new blocks) renamed in document order. */
export function canon(d: Doc, known: ReadonlySet<string>): Json {
  return canonJson(d.toJson(), known);
}

/** `canon` of a node tree as JSON (renames in place and returns `v`). */
export function canonJson(v: Json, known: ReadonlySet<string>): Json {
  let n = 0;
  const go = (value: Json): void => {
    if (!json.isObject(value)) return;
    const attrs = json.get(value, "attrs");
    if (json.isObject(attrs)) {
      const id = json.get(attrs, "blockId");
      if (typeof id === "string" && !known.has(id)) {
        n += 1;
        json.set(attrs, "blockId", `fresh${n}`);
      }
    }
    const kids = json.get(value, "content");
    if (Array.isArray(kids)) for (const k of kids) go(k);
  };
  go(v);
  return v;
}

/** The first differing top-level block of two documents, for failure messages. */
const show = (n: Node | undefined): string => (n === undefined ? "" : json.stringify(n.toJSON()));

export function diff(want: Doc, got: Doc): string {
  const w = want.blocks();
  const g = got.blocks();
  let k = 0;
  for (let i = 0; i < Math.max(w.length, g.length); i++) {
    const a = w[i];
    const b = g[i];
    const same = a === undefined || b === undefined ? a === b : a.eq(b);
    if (!same) {
      k = i;
      break;
    }
  }
  return `block ${k}\nwant ${show(w[k])}\ngot  ${show(g[k])}`;
}

/** The element's Yjs item id, as text. */
export function itemOf(e: Y.XmlElement): string {
  // oxlint-disable-next-line no-underscore-dangle -- Yjs item ids are exposed as _item.
  const item = e._item;
  if (item === null) return "<root>";
  return `<${item.id.client}#${item.id.clock}>`;
}
