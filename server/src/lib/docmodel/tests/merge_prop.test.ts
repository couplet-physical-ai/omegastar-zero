// Tests the write-back id rule with Markdown and HTML.
// Agent edits, moves, deletes, copies or pastes must preserve every surviving block id.
// Untouched blocks and their Yjs elements must stay unchanged.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as fc from "fast-check";
import * as Y from "yjs";
import {
  type Doc,
  FRAGMENT,
  HtmlOpts,
  MarkdownOpts,
  Node,
  WriteSource,
  diff,
  fromHtml,
  fromHtmlOnto,
  fromMarkdown,
  fromMarkdownOnto,
  nodeFromJson,
  readY,
  repair,
  seedNewBlockIds,
  toHtml,
  toMarkdown,
  toMarkdownWith,
  validate,
  writeY,
  writeYChecked,
} from "../index.ts";
import type { Json, JsonObject } from "../index.ts";
import * as json from "../json.ts";
import { isAsciiAlphanumeric, isWhitespace } from "../rs.ts";
import * as docgen from "./docgen/mod.ts";
import { Rng } from "./docgen/mod.ts";

/** One top-level block of the agent's page: where it came from in the current page, if anywhere. */
class Slot {
  public json: Json;
  public original: number | undefined;
  constructor(value: Json, original: number | undefined) {
    this.json = value;
    this.original = original;
  }
}

/** The agent's page and what it did. */
class Agent {
  /** The lookalike arm changed something: one block replaced by a copy shown differently, with another's marker. */
  lookalike = false;
  slots: Slot[] = [];
  edited = new Set<string>();
  /** Placeholder id → the current id it stands for (copies and pasted blocks). */
  aliases: [string, string][] = [];
}

function ids(n: Node, out: string[]): void {
  const id = n.blockId();
  if (id !== undefined) out.push(id);
  for (const c of n.content) ids(c, out);
}

function page(seed: bigint): Doc {
  const r = new Rng(seed);
  const blocks: Json[] = [];
  const n = 4 + r.below(6);
  for (let i = 0; i < n; i++) blocks.push(docgen.block(r, 1));
  let node: Node;
  try {
    node = nodeFromJson({ type: "doc", content: blocks });
  } catch {
    node = Node.default();
  }
  return repair(node);
}

function find(n: Node, id: string): Node | undefined {
  if (n.blockId() === id) return n;
  for (const c of n.content) {
    const hit = find(c, id);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Rust `{:?}` of a string. */
function dbg(s: string | undefined): string {
  return s === undefined ? "None" : JSON.stringify(s);
}

/** Checks one current block that the agent kept at slot `k` of the result. Returns the Rust `Err`, if any. */
function checkBlock(cur: Node, got: Node, edited: Set<string>): string | undefined {
  const all: string[] = [];
  ids(cur, all);
  for (const id of all) {
    const was = find(cur, id);
    const now = find(got, id);
    if (was === undefined || now === undefined) {
      return `${id} no longer names its block (in ${dbg(got.plainText())})`;
    }
    const inner: string[] = [];
    ids(was, inner);
    const touched = inner.some((i) => edited.has(i));
    if (!touched && !now.eq(was)) {
      return `untouched ${id} changed: ${dbg(was.plainText())} -> ${dbg(now.plainText())}`;
    }
    if (edited.has(id) && !now.plainText().includes("zqedit")) {
      return `edited ${id} lost the edit: ${dbg(now.plainText())}`;
    }
  }
  return undefined;
}

function check(current: Doc, a: Agent, result: Doc, samePage: boolean): string | undefined {
  try {
    validate(result.toJson());
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("unported:")) throw e;
    return `invalid: ${String(e)}`;
  }
  const all: string[] = [];
  ids(result.root(), all);
  if (all.length !== new Set(all).size) return "duplicate ids";
  if (samePage) {
    // rules.md's Ids alone: what the agent sent reads as the stored page bar ids, so nothing is written.
    return result.eq(current) ? undefined : "an ids-alone write changed the page";
  }
  if (result.blocks().length !== a.slots.length) {
    return `${result.blocks().length} blocks for ${a.slots.length} slots`;
  }
  const e = checkBlocks(current, a, result);
  if (e !== undefined) return e;
  const known: string[] = [];
  ids(current.root(), known);
  const fresh = (s: Slot, b: Node): boolean => {
    const id = b.blockId();
    return s.original !== undefined || id === undefined || !known.includes(id);
  };
  const n = Math.min(a.slots.length, result.blocks().length);
  for (let i = 0; i < n; i++) {
    if (!fresh(a.slots[i] as Slot, result.blocks()[i] as Node)) return "a copy or pasted block took a current id";
  }
  return undefined;
}

/** Every current block the agent kept names the same block at its slot; deleted ones are gone. */
function checkBlocks(current: Doc, a: Agent, result: Doc): string | undefined {
  const at = new Map<number, number>();
  a.slots.forEach((s, k) => {
    if (s.original !== undefined) at.set(s.original, k);
  });
  const blocks = current.blocks();
  for (let o = 0; o < blocks.length; o++) {
    const b = blocks[o] as Node;
    const k = at.get(o);
    if (k !== undefined) {
      const e = checkBlock(b, result.blocks()[k] as Node, a.edited);
      if (e !== undefined) return e;
      continue;
    }
    const id = b.blockId();
    if (id !== undefined && result.findBlock(id) !== undefined) {
      return `deleted ${id === undefined ? "None" : `Some(${JSON.stringify(id)})`} still named`;
    }
  }
  return undefined;
}

/** Cases per property run (`DOCMODEL_CASES` raises it for a soak). */
function cases(dflt: number): number {
  const v = process.env.DOCMODEL_CASES;
  if (v === undefined || !/^\+?\d+$/.test(v)) return dflt;
  const n = Number(v);
  return n <= 0xffffffff ? n : dflt;
}

function para(id: string, align: string | undefined, content: Json): Json {
  return { type: "paragraph", attrs: { blockId: id, textAlign: align ?? null }, content };
}

// JSON helpers with serde_json `Value` semantics.

/** `Value::pointer` (RFC 6901). */
function pointer(v: Json, ptr: string): Json | undefined {
  if (ptr === "") return v;
  if (!ptr.startsWith("/")) return undefined;
  let cur: Json | undefined = v;
  for (const raw of ptr.slice(1).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key)) return undefined;
      cur = cur[Number(key)];
    } else if (json.isObject(cur)) {
      cur = json.get(cur, key);
    } else {
      return undefined;
    }
    if (cur === undefined) return undefined;
  }
  return cur;
}

/** `v["key"]` read: `Null` when absent or not an object. */
function idx(v: Json | undefined, key: string): Json {
  return json.isObject(v) ? (json.get(v, key) ?? null) : null;
}

/** `v["key"]` as a place (IndexMut): a `Null` turns into an object, a missing key is inserted as `Null`. */
function place(v: JsonObject, key: string): JsonObject {
  let x = json.get(v, key);
  if (!json.isObject(x)) {
    x = {};
    json.set(v, key, x);
  }
  return x;
}

function kids(v: Json): Json[] {
  const c = json.isObject(v) ? json.get(v, "content") : undefined;
  return Array.isArray(c) ? c : [];
}

/** `Option<&Value> == Option<&Value>`. */
function optEq(a: Json | undefined, b: Json | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return json.eq(a, b);
}

function getKey(v: Json, k: string): Json | undefined {
  return json.isObject(v) ? json.get(v, k) : undefined;
}

// The agent.

const TEXT: readonly string[] = ["paragraph", "heading", "decisionItem", "codeBlock", "mathBlock", "diagram"];

/** JSON pointers of the textblocks (with ids) under `v`. */
function textblocks(v: Json, at: string, out: string[]): void {
  const kind = json.asStr(getKey(v, "type")) ?? "";
  if (TEXT.includes(kind) && typeof pointer(v, "/attrs/blockId") === "string") out.push(at);
  kids(v).forEach((c, i) => textblocks(c, `${at}/content/${i}`, out));
}

/** Appends a marked word to one textblock of `v`; returns its id. */
function edit(v: Json, r: Rng): string | undefined {
  const found: string[] = [];
  textblocks(v, "", found);
  const ptr = r.pick<string | undefined>([...found, undefined]);
  if (ptr === undefined) return undefined;
  const tb = pointer(v, ptr);
  if (!json.isObject(tb)) return undefined;
  const id = json.asStr(pointer(tb, "/attrs/blockId"));
  const c = json.get(tb, "content");
  if (Array.isArray(c)) c.push({ type: "text", text: " zqedit" });
  else json.set(tb, "content", [{ type: "text", text: "zqedit" }]);
  return id;
}

function ph(n: number): string {
  return `zqph${String(n).padStart(6, "0")}`;
}

/** Every block id under `v` replaced by a fresh placeholder standing for it. */
function alias(v: Json, aliases: [string, string][]): void {
  const id = json.asStr(pointer(v, "/attrs/blockId"));
  if (id !== undefined && json.isObject(v)) {
    const p = ph(aliases.length);
    json.set(place(v, "attrs"), "blockId", p);
    aliases.push([p, id]);
  }
  for (const c of kids(v)) alias(c, aliases);
}

function jsonIds(v: Json, out: string[]): void {
  const id = json.asStr(pointer(v, "/attrs/blockId"));
  if (id !== undefined) out.push(id);
  for (const c of kids(v)) jsonIds(c, out);
}

/** A slot index to insert at that does not touch a target (targets keep both neighbours, so they stay in place). */
function free(slots: readonly Slot[], targets: Set<number>, r: Rng): number | undefined {
  const hits = (s: Slot | undefined): boolean => s?.original !== undefined && targets.has(s.original);
  const ok: number[] = [];
  for (let p = 0; p <= slots.length; p++) {
    if (!hits(slots[p]) && !(p >= 1 && hits(slots[p - 1]))) ok.push(p);
  }
  return ok.length > 0 ? r.pick(ok) : undefined;
}

/** A block to copy or paste from, never next to another target (each target keeps a neighbour of its own). */
function target(blocks: readonly Json[], targets: Set<number>, r: Rng): number | undefined {
  const i = r.below(blocks.length);
  const near = targets.has(i + 1) || (i >= 1 && targets.has(i - 1));
  if (near) return undefined;
  targets.add(i);
  return i;
}

/** Copies current blocks and pastes paragraphs that keep a target block's current id at any depth. */
function extras(blocks: readonly Json[], a: Agent, targets: Set<number>, r: Rng): Json[] {
  const out: Json[] = [];
  for (let n = r.below(3), k = 0; k < n; k++) {
    const i = target(blocks, targets, r);
    if (i === undefined) continue;
    const copy = json.clone(blocks[i] as Json);
    alias(copy, a.aliases);
    out.push(copy);
  }
  for (let n = r.below(3), k = 0; k < n; k++) {
    const i = target(blocks, targets, r);
    if (i === undefined) continue;
    const all: string[] = [];
    jsonIds(blocks[i] as Json, all);
    const p = ph(a.aliases.length);
    if (all.length === 0) throw new Error("index out of bounds: the len is 0 but the index is 0");
    a.aliases.push([p, r.pick(all)]);
    out.push({ type: "paragraph", attrs: { blockId: p }, content: [{ type: "text", text: "zqimp" }] });
  }
  for (let n = r.below(3), k = 0; k < n; k++) {
    out.push({ type: "paragraph", content: [{ type: "text", text: "zqnew" }] });
  }
  return out;
}

function topBlocks(current: Doc): Json[] {
  const c = json.get(current.toJson(), "content");
  return Array.isArray(c) ? json.clone(c) : [];
}

/** Random agent edits of `current`; `moves` allows moving blocks. */
function agent(current: Doc, r: Rng, moves: boolean): Agent {
  const blocks = topBlocks(current);
  const a = new Agent();
  const slots = blocks.map((b, i) => new Slot(json.clone(b), i));
  for (const s of slots) {
    if (r.chance(30)) {
      const id = edit(s.json, r);
      if (id !== undefined) a.edited.add(id);
    }
  }
  const targets = new Set<number>();
  const extra = extras(blocks, a, targets, r);
  const fixed = new Set<number>();
  for (const t of targets) {
    fixed.add(t - 1);
    fixed.add(t);
    fixed.add(t + 1);
  }
  const movable = (s: Slot): boolean => s.original !== undefined && !fixed.has(s.original);
  for (let n = r.below(3), it = 0; it < n; it++) {
    const k: number[] = [];
    slots.forEach((s, i) => {
      if (movable(s)) k.push(i);
    });
    if (k.length === 0 || slots.length < 2) break;
    const gone = slots.splice(r.pick(k), 1)[0] as Slot;
    if (moves) {
      const p = free(slots, targets, r);
      if (p !== undefined) slots.splice(p, 0, gone);
    }
  }
  for (const j of extra) {
    const p = free(slots, targets, r);
    if (p !== undefined) slots.splice(p, 0, new Slot(j, undefined));
  }
  a.slots = slots;
  return a;
}

function agentDoc(a: Agent): Doc {
  return validate({ type: "doc", content: a.slots.map((s) => json.clone(s.json)) });
}

function withIds(): MarkdownOpts {
  return { ...MarkdownOpts.default(), blockIds: true };
}

/** Rust `replace(from, to)`: every occurrence. */
function replaceAll(s: string, from: string, to: string): string {
  return s.split(from).join(to);
}

function markdown(a: Agent): string {
  let md = toMarkdownWith(agentDoc(a), withIds());
  for (const [p, id] of a.aliases) md = replaceAll(md, `b:${p}`, `b:${id}`);
  return md;
}

function html(a: Agent): string {
  let h = toHtml(agentDoc(a), HtmlOpts.default());
  for (const [p, id] of a.aliases) h = replaceAll(h, `"${p}"`, `"${id}"`);
  return h;
}

type Format = "Markdown" | "Html";
const FORMAT_INDEX: Record<Format, number> = { Markdown: 0, Html: 1 };

/** How often the ids-alone hatch applied, per format (printed by the property, so a jump is visible). */
const HATCH = [0, 0];
/** Lookalike-arm cases run, and how often the hatch applied in one (a reader that shows every change: never). */
const ARM = [0, 0];

/**
 * The agent's text and the current page's are equal after `f` reads them back with block ids ignored.
 * Since that reader is under test, agent JSON may differ from the current page only by `f`'s documented lossy pairs.
 * Returns a boolean or an error message, matching Rust's `Result<bool, String>`.
 */
function hatch(f: Format, current: Doc, a: Agent, sent: string): boolean | { err: string } {
  const [stored, back] =
    f === "Markdown"
      ? [toMarkdownWith(current, withIds()), fromMarkdown(sent)]
      : [toHtml(current, HtmlOpts.default()), fromHtml(sent)];
  const read = (t: string): Doc => (f === "Markdown" ? fromMarkdown(t) : fromHtml(t));
  if (!json.eq(noIds(back.toJson()), noIds(read(stored).toJson()))) return false;
  (HATCH as number[])[FORMAT_INDEX[f]] = (HATCH[FORMAT_INDEX[f]] as number) + 1;
  if (a.lookalike) ARM[1] = (ARM[1] as number) + 1;
  const [ag, cur] = [noIds(agentDoc(a).toJson()), noIds(current.toJson())];
  if (onlyLossy(f, ag, cur)) return true;
  return { err: `ids-alone on a difference ${f} shows` };
}

/** The test's own walk: `a` and `b` are equal but for pairs `f` documents as written alike. */
function onlyLossy(f: Format, a: Json, b: Json): boolean {
  if (json.eq(a, b) || lossyPair(f, a, b) || lossyPair(f, b, a)) return true;
  const same = (k: string): boolean => optEq(getKey(a, k), getKey(b, k));
  const [ka, kb] = [kids(a), kids(b)];
  const shell = same("type") && same("attrs") && same("text") && same("marks") && ka.length === kb.length;
  return shell && ka.every((x, i) => onlyLossy(f, x, kb[i] as Json));
}

const LONE_BREAK = "A paragraph or decision holding one lone `hardBreak` reads back empty";

/**
 * Node kinds a format writes alike with one lone `hardBreak` and empty, each with the dialect.md sentence that says
 * so (`lossy_pairs_are_documented_in_dialect_md`). HTML has none.
 */
const LOSSY: readonly [Format, string, string][] = [
  ["Markdown", "paragraph", LONE_BREAK],
  ["Markdown", "decisionItem", LONE_BREAK],
];

function lossyPair(f: Format, loneBreak: Json, empty: Json): boolean {
  const kind = json.asStr(getKey(loneBreak, "type")) ?? "";
  const alike =
    optEq(getKey(loneBreak, "type"), getKey(empty, "type")) && optEq(getKey(loneBreak, "attrs"), getKey(empty, "attrs"));
  const isBreak = json.eq(kids(loneBreak), [{ type: "hardBreak" }]);
  const listed = LOSSY.some(([g, k]) => g === f && k === kind);
  return listed && alike && isBreak && kids(empty).length === 0;
}

/** `v` without block ids. */
function noIds(v: Json): Json {
  if (Array.isArray(v)) return v.map(noIds);
  if (json.isObject(v)) {
    const out: JsonObject = {};
    for (const [k, x] of json.entries(v)) if (k !== "blockId") json.set(out, k, noIds(x));
    return out;
  }
  return v;
}

// Yjs.

/** yrs `format!("{:?}", branch.id())`: the type's item id. Only compared with itself. */
function yid(t: Y.AbstractType<any>): string {
  // oxlint-disable-next-line no-underscore-dangle -- yjs internal: item id is only available via _item
  const item = t._item;
  return item === null ? "root" : `<${item.id.client}#${item.id.clock}>`;
}

function write(y: Y.Doc, f: Y.XmlFragment, d: Doc): void {
  y.transact(() => writeY(f, d));
}

function load(d: Doc): [Y.Doc, Y.XmlFragment, Doc] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  write(y, f, d);
  return [y, f, readY(f)];
}

function elements(f: Y.XmlFragment): Map<string, string> {
  const read = readY(f);
  const idsList = read.blocks().map((b) => b.blockId() ?? "");
  const els = f.toArray().map((c) => yid(c));
  const out = new Map<string, string>();
  for (let i = 0; i < Math.min(idsList.length, els.length); i++) out.set(idsList[i] as string, els[i] as string);
  return out;
}

/** Untouched, unmoved top-level blocks keep their Yjs element after `result` is written. */
function checkYjs(current: Doc, a: Agent, result: Doc, y: Y.Doc, f: Y.XmlFragment): string | undefined {
  const before = elements(f);
  write(y, f, result);
  const after = elements(f);
  const kept = new Set<number>();
  for (const s of a.slots) if (s.original !== undefined) kept.add(s.original);
  const blocks = current.blocks();
  for (let o = 0; o < blocks.length; o++) {
    if (!kept.has(o)) continue;
    const b = blocks[o] as Node;
    const inner: string[] = [];
    ids(b, inner);
    const id = b.blockId() ?? "";
    if (!inner.some((i) => a.edited.has(i)) && before.get(id) !== after.get(id)) {
      return `untouched ${id} got a new Yjs element`;
    }
  }
  return undefined;
}

/** One write-back of seed's page by its agent through markdown, HTML and (without moves) Yjs. */
function caseRun(seed: bigint, moves: boolean): string | undefined {
  return runCase(seed, moves, new Rng(seed ^ 0x5bd1e995n).chance(25));
}

/** `lookalike`: the agent is the lookalike arm instead of random edits (one case in four in the property). */
function runCase(seed: bigint, moves: boolean, lookalike: boolean): string | undefined {
  seedNewBlockIds(seed);
  const [y, f, current] = load(page(seed));
  const r = new Rng(seed ^ 0x9e3779b9n);
  const a = lookalike ? lookalikeAgent(current, r) : agent(current, r, moves);
  const e = writeBack(current, a, y, f, moves || lookalike);
  return e === undefined ? undefined : `seed ${seed}: ${e}`;
}

/**
 * Replaces block `i` with a copy that differs visibly in one feature: alignment, code language, heading level, bold,
 * or link target.
 * The copy gets block `k`'s marker and is never placed beside `i`, so the original's claim wins as in `extras`.
 */
function lookalikeAgent(current: Doc, r: Rng): Agent {
  const blocks = topBlocks(current);
  const slots = blocks.map((b, i) => new Slot(json.clone(b), i));
  const a = new Agent();
  const i = r.below(blocks.length);
  const k = r.below(blocks.length);
  const apart = Math.abs(i - k) >= 2;
  const copy = noIds(blocks[i] as Json);
  const kId = json.asStr(pointer(blocks[k] as Json, "/attrs/blockId"));
  const shown = apart && shownDifferently(copy, r);
  if (shown && kId !== undefined && json.isObject(copy)) {
    json.set(place(copy, "attrs"), "blockId", "zqph000000");
    a.aliases.push(["zqph000000", kId]);
    slots[i] = new Slot(copy, undefined);
    a.lookalike = true;
    ARM[0] = (ARM[0] as number) + 1;
  }
  a.slots = slots;
  return a;
}

/**
 * Changes one thing every format shows on `v`'s first textblock (never a mark in a code block, which holds none);
 * false when none applies.
 */
function shownDifferently(v: Json, r: Rng): boolean {
  const tb = firstTextblock(v);
  if (tb === undefined) return false;
  const kind = json.asStr(idx(tb, "type")) ?? "";
  const ways: string[] = [];
  if (pointer(tb, "/attrs/textAlign") !== undefined) ways.push("align");
  if (kind === "codeBlock") ways.push("language");
  else if (kind === "heading") ways.push("level");
  if (plainWord(tb) !== undefined && kind !== "codeBlock") ways.push("bold");
  if (linked(tb) !== undefined) ways.push("href");
  if (ways.length === 0) return false;
  change(tb, r.pick(ways), r);
  return true;
}

function firstTextblock(v: Json): JsonObject | undefined {
  if (!json.isObject(v)) return undefined;
  const kind = json.asStr(json.get(v, "type")) ?? "";
  if (["paragraph", "heading", "codeBlock"].includes(kind)) return v;
  const c = json.get(v, "content");
  if (!Array.isArray(c)) return undefined;
  for (const x of c) {
    const hit = firstTextblock(x);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Index of a mark-less text child made only of ASCII words (markdown writes `**…**` around it faithfully). */
const word = (t: string): boolean =>
  t !== "" && t.split(" ").every((w) => w !== "" && Array.from(w).every((c) => isAsciiAlphanumeric(c)));

function plainWord(tb: Json): number | undefined {
  const i = kids(tb).findIndex((c) => {
    const t = json.asStr(idx(c, "text"));
    return json.eq(idx(c, "type"), "text") && getKey(c, "marks") === undefined && t !== undefined && word(t);
  });
  return i < 0 ? undefined : i;
}

const hasLink = (c: Json): boolean => {
  const m = idx(c, "marks");
  return Array.isArray(m) && m.some((x) => json.eq(idx(x, "type"), "link"));
};

function linked(tb: Json): number | undefined {
  const i = kids(tb).findIndex(hasLink);
  return i < 0 ? undefined : i;
}

function change(tb: JsonObject, way: string, r: Rng): void {
  const attrs = (): JsonObject => place(tb, "attrs");
  switch (way) {
    case "align": {
      const now = idx(idx(tb, "attrs"), "textAlign");
      const other = ["left", "center", "right", "justify"].filter((x) => !json.eq(now, x));
      json.set(attrs(), "textAlign", r.pick(other));
      break;
    }
    case "language":
      json.set(attrs(), "language", json.eq(idx(idx(tb, "attrs"), "language"), "rust") ? "c++" : "rust");
      break;
    case "level":
      json.set(attrs(), "level", ((json.asU64(idx(idx(tb, "attrs"), "level")) ?? 1) % 6) + 1);
      break;
    case "bold": {
      const i = plainWord(tb) ?? 0;
      const c = kids(tb)[i];
      if (json.isObject(c)) json.set(c, "marks", [{ type: "bold" }]);
      break;
    }
    default: {
      const i = linked(tb) ?? 0;
      const marks = idx(kids(tb)[i], "marks");
      for (const m of Array.isArray(marks) ? marks : []) {
        if (json.isObject(m) && json.eq(idx(m, "type"), "link")) {
          json.set(place(m, "attrs"), "href", "https://x.io/zq-changed");
        }
      }
    }
  }
}

function writeBack(current: Doc, a: Agent, y: Y.Doc, f: Y.XmlFragment, moves: boolean): string | undefined {
  const md = markdown(a);
  const result = fromMarkdownOnto(current, md);
  const same = hatch("Markdown", current, a, md);
  if (typeof same !== "boolean") return `${same.err}\n${md}`;
  let e = check(current, a, result, same);
  if (e !== undefined) return `${e}\n${md}`;
  const pageHtml = html(a);
  const viaHtml = fromHtmlOnto(current, pageHtml);
  const sameHtml = hatch("Html", current, a, pageHtml);
  if (typeof sameHtml !== "boolean") return `html: ${sameHtml.err}`;
  e = check(current, a, viaHtml, sameHtml);
  if (e !== undefined) return `html: ${e}`;
  if (!moves) return checkYjs(current, a, result, y, f);
  return undefined;
}

/** Each top-level block id → a sticky position at the start of its element (a comment thread's anchor) and its node. */
function anchors(y: Y.Doc, f: Y.XmlFragment): string[] {
  const read = readY(f);
  const els = f.toArray().filter((c): c is Y.XmlElement => c instanceof Y.XmlElement);
  const sticky = els.map((e) => {
    const rel = Y.createRelativePositionFromTypeIndex(e, 0, 0);
    const abs = Y.createAbsolutePositionFromRelativePosition(rel, y);
    return abs === null ? "None" : `Some(${yid(abs.type)} ${abs.index} ${abs.assoc})`;
  });
  const out: string[] = [];
  const blocks = read.blocks();
  for (let i = 0; i < Math.min(blocks.length, sticky.length); i++) {
    const b = blocks[i] as Node;
    out.push(`${JSON.stringify(b.blockId() ?? "")} ${sticky[i]} ${json.stringify(b.toJSON())}`);
  }
  return out;
}

function markdownOf(d: Doc): string {
  return toMarkdown(d);
}

const h = (d: Doc): string => toHtml(d, HtmlOpts.default());

const wrap = (kind: string, content: Json): Doc => {
  const node = { type: kind, content };
  const block = kind === "decisionItem" ? { type: "decisionList", content: [node] } : node;
  return validate({ type: "doc", content: [block] });
};

const flat = (s: string): string => {
  const words: string[] = [];
  let cur = "";
  for (const c of s) {
    if (isWhitespace(c)) {
      if (cur !== "") words.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur !== "") words.push(cur);
  return words.join(" ");
};

const x = (): Json => [{ type: "text", text: "x" }];

describe("tests", () => {
  /** The property, counting how often the ids-alone hatch applied. */
  test(
    "write_back_keeps_every_id_on_its_block",
    async () => {
      let failure: unknown;
      try {
        await fc.assert(
          fc.property(fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }), fc.boolean(), (seed: bigint, moves: boolean) => {
            const r = caseRun(seed, moves);
            if (r !== undefined) throw new Error(r);
          }),
          { numRuns: cases(128) },
        );
      } catch (e) {
        failure = e;
      }
      console.error(`HATCH markdown ${HATCH[0]} html ${HATCH[1]} of ${cases(128)} cases`);
      console.error(`HATCH lookalike arm: ${ARM[0]} cases changed one shown thing, hatch applied in ${ARM[1]}`);
      if (failure !== undefined) throw failure;
    },
    1_800_000,
  );

  // Moving ids between equal empty paragraphs keeps the page unchanged in every format.
  test("soak_seed_8549336170044528086_moving_ids_between_equal_blocks_keeps_the_page", () => {
    const e = runCase(8_549_336_170_044_528_086n, false, false);
    if (e !== undefined) throw new Error(e);
  });

  // Deleting an empty paragraph and pasting a marked copy of a lone-hard-break paragraph writes the same `&nbsp;`.
  // The ids-alone rule keeps the page unchanged.
  test("soak_seed_17071480777313151982_a_paste_that_reads_as_the_deleted_block_keeps_the_page", () => {
    const e = runCase(17_071_480_777_313_151_982n, false, false);
    if (e !== undefined) throw new Error(e);
  });

  /**
   * The agent deletes an empty paragraph and pastes, with its marker, a copy of a lone-hard-break paragraph: markdown
   * shows the page as it was. Nothing is written, the answer says so, and every anchor and link keeps its block.
   */
  test("an_ids_alone_write_never_moves_an_id_to_other_content", () => {
    const d = {
      type: "doc",
      content: [
        para("hardbreak1", undefined, [{ type: "hardBreak" }]),
        para("textblock1", undefined, [{ type: "text", text: "x" }]),
        para("emptypara1", undefined, []),
      ],
    };
    const [y, f, current] = load(validate(d));
    const stored = toMarkdownWith(current, withIds());
    const sent = replaceAll(stored, "b:emptypara1", "b:hardbreak1");
    expect(sent, "the agent dropped emptypara1's marker and wrote hardbreak1's twice").not.toBe(stored);
    const result = fromMarkdownOnto(current, sent);
    expect(json.stringify(result.toJson()), "nothing is written").toBe(json.stringify(current.toJson()));
    expect(diff(current, result).length, "the server answers changed_blocks 0 and the same content_rev").toBe(0);
    const before = anchors(y, f);
    const state = Y.encodeStateAsUpdate(y);
    let deletedNone = false;
    try {
      const w = y.transact(() => writeYChecked(f, result, WriteSource.Markdown(sent)));
      deletedNone = w.deleted.length === 0;
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("unported:")) throw e;
      deletedNone = false;
    }
    expect(deletedNone, "no block reported deleted").toBe(true);
    expect(Y.encodeStateAsUpdate(y), "the room is unchanged").toEqual(state);
    expect(anchors(y, f), "every anchor and link resolves to the same block and content").toEqual(before);
    const kindsOf = (id: string): string[] | undefined => result.findBlock(id)?.content.map((c) => c.type);
    expect([kindsOf("hardbreak1"), kindsOf("emptypara1")]).toEqual([["hardBreak"], []]);
  });

  /**
   * A copy with a visible Markdown difference, such as alignment, cannot be an ids-alone write.
   * The property's hatch allows only documented lossy pairs. A reader that drops alignment fails this case.
   */
  test("the_hatch_never_excuses_a_difference_the_format_shows", () => {
    const d = {
      type: "doc",
      content: [
        para("leftalign1", "left", x()),
        para("centered01", "center", x()),
        para("lastblock1", undefined, [{ type: "text", text: "y" }]),
      ],
    };
    const [y, f, current] = load(validate(d));
    const blocks = topBlocks(current);
    const copy = json.clone(blocks[0] as Json) as JsonObject;
    json.set(place(copy, "attrs"), "blockId", "zqph000000");
    const a = new Agent();
    a.slots = [
      new Slot(json.clone(blocks[0] as Json), 0),
      new Slot(copy, undefined),
      new Slot(json.clone(blocks[2] as Json), 2),
    ];
    a.aliases = [["zqph000000", "leftalign1"]];
    const e = writeBack(current, a, y, f, false);
    if (e !== undefined) throw new Error(e);
  });

  /** The lossy table and dialect.md cannot drift: each listed pair is documented there. */
  test("lossy_pairs_are_documented_in_dialect_md", () => {
    const dialect = flat(readFileSync(new URL("../markdown/dialect.md", import.meta.url), "utf8"));
    for (const [f, kind, sentence] of LOSSY) {
      expect(dialect.includes(flat(sentence)), `${f} ${kind}: ${JSON.stringify(sentence)} is not in dialect.md`).toBe(
        true,
      );
    }
  });

  /** Each listed pair is written alike by its format, and differently by every format not listed for it. */
  test("each_lossy_pair_is_written_alike_only_by_its_format", () => {
    for (const [, kind] of LOSSY) {
      const [lone, empty] = [wrap(kind, [{ type: "hardBreak" }]), wrap(kind, [])];
      const first = (d: Doc): Json => noIds(kids(d.toJson())[0] ?? null);
      const node = (d: Doc): Json => (kind === "decisionItem" ? (kids(first(d))[0] ?? null) : first(d));
      expect(lossyPair("Markdown", node(lone), node(empty)), `${kind} is in the table`).toBe(true);
      expect(markdownOf(lone), `${kind}: markdown writes both alike`).toBe(markdownOf(empty));
      expect(h(lone), `${kind}: HTML shows the difference, so it lists no pair`).not.toBe(h(empty));
      expect(lossyPair("Html", node(lone), node(empty))).toBe(false);
    }
  });

  /**
   * These seeds produce lookalike cases with a visible alignment difference.
   * The real reader preserves that difference, and the arm continues to generate these cases.
   */
  test("lookalike_seeds_that_caught_a_reader_dropping_alignment", () => {
    for (const seed of [
      16_289_377_154_210_230_260n,
      3_929_943_469_507_042_740n,
      6_740_334_455_453_978_010n,
      10_274_507_483_491_101_114n,
      10_118_874_768_673_289_096n,
    ]) {
      const e = runCase(seed, false, true);
      if (e !== undefined) throw new Error(e);
    }
  });

  // The lookalike arm does not add marks inside code blocks. The schema would reject such a generated mark.
  test("the_lookalike_arm_never_marks_code", () => {
    const r = new Rng(1_255_898_947_289_249_133n);
    let code = 0;
    for (let n = 0; n < 5000; n++) {
      const block = docgen.block(r, 1);
      if (json.eq(idx(block, "type"), "codeBlock")) {
        const before = json.clone(idx(block, "content"));
        shownDifferently(block, r);
        expect(
          json.eq(idx(block, "content"), before),
          `a mark added inside a code block: ${json.stringify(block)}`,
        ).toBe(true);
        code += 1;
      }
    }
    expect(code > 50, `${code} code blocks generated`).toBe(true);
  });

  // The lookalike arm assigns block k's marker to an adjacent copy that reads like k.
  // Document order resolves this tie, as specified in rules.md.
  test("an_identical_copy_next_to_its_block_takes_the_id_and_the_stored_element_stays", () => {
    const d = {
      type: "doc",
      content: [
        para("textblock1", undefined, [{ type: "text", text: "x" }]),
        para("emptynull1", undefined, []),
        para("emptyleft1", "left", []),
      ],
    };
    const [y, f, current] = load(validate(d));
    const stored = toMarkdownWith(current, withIds());
    const sent = replaceAll(stored, "<!-- b:emptynull1 -->", "<!-- b:emptyleft1 align=left -->");
    expect(sent).not.toBe(stored);
    const result = fromMarkdownOnto(current, sent);
    const got = result.blocks().map((b) => b.blockId());
    expect(got.slice(0, 2), "both claims untouched: the first one wins").toEqual(["textblock1", "emptyleft1"]);
    expect(
      got[2] !== undefined && got[2] !== "emptyleft1" && got[2] !== "emptynull1",
      "the other gets a fresh id",
    ).toBe(true);
    const element = (id: string): string | undefined => elements(f).get(id);
    const before = element("emptyleft1");
    write(y, f, result);
    expect(element("emptyleft1"), "the id keeps its stored element, and its content is the same").toBe(
      before as string,
    );
    expect(element("emptynull1"), "the replaced block is gone").toBeUndefined();
  });
});
