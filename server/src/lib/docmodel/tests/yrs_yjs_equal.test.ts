// Reproduce the patched yrs case where text splits inside a UTF-16 surrogate pair using Yjs 13.6.33. Fixtures:
// `tests/yjs_surrogate` (`case_*.json` from `gen.mjs`) and `split-fixtures.json` (from docs-qa).
//
// Replay each fixture into Yjs docs, including each doc's local updates in recorded order. Assert text, deltas, map
// JSON, state vectors, full states, diffs, merges, and reloads. Decode unit by unit and count bytes.

// The Rust test ran each job with both yrs offset kinds. It passed no text index, so updates, state vectors, and clocks
// remained UTF-16 in either kind. Only `Text::len` changed units.
// The Utf16 run reads Yjs's length counter (`Y.Text.length`). The Bytes run counts live text as UTF-8 bytes, matching
// yrs's Bytes counter (`str::len()` per string item and one per embed), then compares it with the delta's byte length.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import * as decoding from "lib0/decoding";
import * as Y from "yjs";
import * as json from "../json.ts";
import type { Json, JsonObject } from "../json.ts";
import { debugStr, utf8Len } from "../rs.ts";

type Value = Json;

/** Rust ran each job on its own thread with this limit; here a job that takes longer is reported as failed. */
const JOB_TIMEOUT_MS = 600_000;
const RELOAD_CLIENT = 0x1f_ffff;
const SPLIT_PEER = 3;
type OffsetKind = "Bytes" | "Utf16";
const MODES: [string, OffsetKind][] = [
  ["bytes", "Bytes"],
  ["utf16", "Utf16"],
];

// Each job's documents use one offset kind. Bytes is yrs's default and matches the Rust server.
// `WRONG_LEN` records reads of `Text::len` using the other kind in this job.
let OFFSETS: OffsetKind = "Bytes";
let WRONG_LEN: string[] = [];

// ---- canonical decode: each struct becomes one unit per clock, so struct boundaries do not matter ----

/** (client, clock). */
type Id = [number, number];

type Piece = { kind: "Deleted" } | { kind: "Code"; code: number } | { kind: "Value"; value: string };

type Unit =
  | { kind: "Gc" }
  | { kind: "Skip" }
  | {
      kind: "Item";
      origin: Id | undefined;
      right: Id | undefined;
      parent: string | undefined;
      piece: Piece;
    };

class Canon {
  /** Keyed by `client:clock` (`ids` holds the tuple). */
  units = new Map<string, Unit>();
  ids = new Map<string, Id>();
  deletes = new Map<number, [number, number][]>();
}

const idKey = (id: Id): string => `${id[0]}:${id[1]}`;

function canon(update: Uint8Array): Canon {
  const d = decoding.createDecoder(update);
  const c = new Canon();
  const clients = decoding.readVarUint(d);
  for (let i = 0; i < clients; i++) readClientStructs(d, c);
  readDeletes(d, c);
  return c;
}

function readClientStructs(d: decoding.Decoder, c: Canon): void {
  const structs = decoding.readVarUint(d);
  const client = decoding.readVarUint(d);
  let clock = decoding.readVarUint(d);
  for (let i = 0; i < structs; i++) {
    const units = readStruct(d, [client, clock]);
    for (const unit of units) {
      const id: Id = [client, clock];
      c.units.set(idKey(id), unit);
      c.ids.set(idKey(id), id);
      clock += 1;
    }
  }
}

function readStruct(d: decoding.Decoder, id: Id): Unit[] {
  const info = decoding.readUint8(d);
  switch (info & 0x1f) {
    case 0:
      return Array.from({ length: decoding.readVarUint(d) }, (): Unit => ({ kind: "Gc" }));
    case 10:
      return Array.from({ length: decoding.readVarUint(d) }, (): Unit => ({ kind: "Skip" }));
    default:
      return readItem(d, id, info);
  }
}

// Unit i > 0 of an item has the previous clock as origin and no parent info, exactly as if encoded on its own.
function readItem(d: decoding.Decoder, id: Id, info: number): Unit[] {
  const origin = (info & 0x80) !== 0 ? readId(d) : undefined;
  const right = (info & 0x40) !== 0 ? readId(d) : undefined;
  const parent = (info & 0xc0) === 0 ? readParent(d, info) : undefined;
  const pieces = readContent(d, info & 0x1f);
  return pieces.map((piece, i): Unit => ({
    kind: "Item",
    origin: i === 0 ? origin : [id[0], id[1] + i - 1],
    right,
    parent: i === 0 ? parent : undefined,
    piece,
  }));
}

function readId(d: decoding.Decoder): Id {
  const client = decoding.readVarUint(d);
  const clock = decoding.readVarUint(d);
  return [client, clock];
}

function readParent(d: decoding.Decoder, info: number): string {
  const parent = decoding.readVarUint(d) === 1 ? `root ${decoding.readVarString(d)}` : `item ${fmtId(readId(d))}`;
  if ((info & 0x20) === 0) return parent;
  return `${parent} sub ${decoding.readVarString(d)}`;
}

function readContent(d: decoding.Decoder, kind: number): Piece[] {
  switch (kind) {
    case 1:
      return Array.from({ length: decoding.readVarUint(d) }, (): Piece => ({ kind: "Deleted" }));
    case 4: {
      const str = decoding.readVarString(d);
      const out: Piece[] = [];
      for (let i = 0; i < str.length; i++) out.push({ kind: "Code", code: str.charCodeAt(i) });
      return out;
    }
    case 2: {
      const n = decoding.readVarUint(d);
      const out: Piece[] = [];
      for (let i = 0; i < n; i++) out.push(value("json", decoding.readVarString(d)));
      return out;
    }
    case 8: {
      const n = decoding.readVarUint(d);
      const out: Piece[] = [];
      for (let i = 0; i < n; i++) out.push(value("any", jsonOf(decoding.readAny(d))));
      return out;
    }
    default:
      return [readSingle(d, kind)];
  }
}

function readSingle(d: decoding.Decoder, kind: number): Piece {
  switch (kind) {
    case 3:
      return value("binary", hex(decoding.readVarUint8Array(d)));
    case 5:
      return value("embed", jsonOf(readJson(d)));
    case 6: {
      const key = decoding.readVarString(d);
      return value("format", `${key}=${jsonOf(readJson(d))}`);
    }
    case 7: {
      const typeRef = decoding.readVarUint(d);
      const name = typeRef === 3 || typeRef === 5 ? decoding.readVarString(d) : "";
      return value("type", `${typeRef} ${name}`);
    }
    case 9: {
      const guid = decoding.readVarString(d);
      return value("doc", `${guid} ${jsonOf(decoding.readAny(d))}`);
    }
    default:
      throw new Error(`unknown item content ref ${kind}`);
  }
}

/** `read_json`: a string holding JSON. */
function readJson(d: decoding.Decoder): unknown {
  return JSON.parse(decoding.readVarString(d)) as unknown;
}

function value(kind: string, v: string): Piece {
  return { kind: "Value", value: `${kind} ${v}` };
}

function readDeletes(d: decoding.Decoder, c: Canon): void {
  const clients = decoding.readVarUint(d);
  for (let i = 0; i < clients; i++) {
    const client = decoding.readVarUint(d);
    const ranges = decoding.readVarUint(d);
    let list = c.deletes.get(client);
    if (list === undefined) {
      list = [];
      c.deletes.set(client, list);
    }
    for (let j = 0; j < ranges; j++) {
      const clock = decoding.readVarUint(d);
      list.push([clock, clock + decoding.readVarUint(d)]);
    }
  }
  for (const [client, list] of c.deletes) {
    const merged = mergeRanges(list);
    if (merged.length === 0) c.deletes.delete(client);
    else c.deletes.set(client, merged);
  }
}

function mergeRanges(list: [number, number][]): [number, number][] {
  const kept = list.filter(([a, b]) => a < b);
  kept.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: [number, number][] = [];
  for (const [a, b] of kept) {
    const last = out.at(-1);
    if (last !== undefined && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function fmtId(id: Id): string {
  return `(${id[0]}, ${id[1]})`;
}

function fmtOpt<T>(v: T | undefined, f: (x: T) => string): string {
  return v === undefined ? "None" : `Some(${f(v)})`;
}

function fmtPiece(p: Piece): string {
  switch (p.kind) {
    case "Deleted":
      return "Deleted";
    case "Code":
      return `Code(${p.code})`;
    case "Value":
      return `Value(${JSON.stringify(p.value)})`;
  }
}

function fmtUnit(u: Unit): string {
  switch (u.kind) {
    case "Gc":
      return "Gc";
    case "Skip":
      return "Skip";
    case "Item":
      return `Item { origin: ${fmtOpt(u.origin, fmtId)}, right: ${fmtOpt(u.right, fmtId)}, parent: ${fmtOpt(
        u.parent,
        (text) => JSON.stringify(text),
      )}, piece: ${fmtPiece(u.piece)} }`;
  }
}

function fmtDeletes(m: Map<number, [number, number][]>): string {
  const clients = [...m.keys()].toSorted((a, b) => a - b);
  const body = clients.map((c) => `${c}: [${(m.get(c) ?? []).map(([a, b]) => `(${a}, ${b})`).join(", ")}]`);
  return `{${body.join(", ")}}`;
}

function firstDifference(a: Canon, b: Canon): string | undefined {
  if (fmtDeletes(a.deletes) !== fmtDeletes(b.deletes)) {
    return `delete set: replay ${fmtDeletes(a.deletes)} vs yjs ${fmtDeletes(b.deletes)}`;
  }
  const keys = new Map<string, Id>([...a.ids, ...b.ids]);
  const sorted = [...keys.values()].toSorted((x, y) => x[0] - y[0] || x[1] - y[1]);
  const show = (c: Canon, k: string): string => fmtOpt(c.units.get(k), fmtUnit);
  const at = sorted.find((id) => show(a, idKey(id)) !== show(b, idKey(id)));
  if (at === undefined) return undefined;
  return `clock ${fmtId(at)}: replay ${show(a, idKey(at))} vs yjs ${show(b, idKey(at))}`;
}

// ---- byte-equality tally (reported) and the decoded-equality assertion ----

interface Count {
  byteEqual: number;
  total: number;
}

class Tally {
  counts = new Map<string, Count>();

  private entry(kind: string): Count {
    let c = this.counts.get(kind);
    if (c === undefined) {
      c = { byteEqual: 0, total: 0 };
      this.counts.set(kind, c);
    }
    return c;
  }

  note(kind: string, mine: Uint8Array, js: Uint8Array): void {
    const c = this.entry(kind);
    c.total += 1;
    c.byteEqual += bytesEq(mine, js) ? 1 : 0;
  }

  add(other: Tally): void {
    for (const [kind, c] of other.counts) {
      const mine = this.entry(kind);
      mine.byteEqual += c.byteEqual;
      mine.total += c.total;
    }
  }
}

function bytesEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function assertDecodedEq(kind: string, mine: Uint8Array, js: Uint8Array, ctx: string, tally: Tally): void {
  tally.note(kind, mine, js);
  const diff = firstDifference(canon(mine), canon(js));
  if (diff !== undefined) throw new Error(`${ctx}: ${kind} differs from yjs once decoded: ${diff}`);
}

function assertEq(got: Value | undefined, want: Value | undefined, msg: string): void {
  if (!json.eq(got, want)) {
    throw new Error(`${msg}\n  left: ${JSON.stringify(got)}\n right: ${JSON.stringify(want)}`);
  }
}

// ---- yjs docs and what they read ----

function newDoc(client: number): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = client;
  return doc;
}

/**
 * What Yjs logs when a remote update moves the document's own client clock and it picks a new client id.
 * A replayed doc keeps its Yjs client id and applies its own updates, so Yjs logs this once per replay.
 * It never edits locally, so the new id changes nothing.
 */
const CLIENT_ID_NOTICE = "Changed the client-id because another client seems to be using it.";

/** Runs `fn` with that one yjs notice left out of the log. */
function quietly<T>(fn: () => T): T {
  const log = console.log;
  console.log = (...args: unknown[]): void => {
    if (!args.some((a) => typeof a === "string" && a.includes(CLIENT_ID_NOTICE))) log(...args);
  };
  try {
    return fn();
  } finally {
    console.log = log;
  }
}

function apply(doc: Y.Doc, update: Uint8Array): void {
  Y.applyUpdate(doc, update);
}

function fullState(doc: Y.Doc): Uint8Array {
  return Y.encodeStateAsUpdate(doc);
}

function svMap(sv: Map<number, number>): string {
  const entries = [...sv].filter(([, k]) => k > 0).toSorted((a, b) => a[0] - b[0]);
  return `{${entries.map(([c, k]) => `${c}: ${k}`).join(", ")}}`;
}

/** A value read from yjs (`Any`) as a canonical JSON-like string; map keys sorted, so two decodes compare equal. */
function jsonOf(v: unknown): string {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (typeof v === "bigint") return `${v}n`;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (typeof v === "string") return JSON.stringify(v);
  if (v instanceof Uint8Array) return `buffer ${hex(v)}`;
  if (Array.isArray(v)) return `[${v.map(jsonOf).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).toSorted(json.cmpStr);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${jsonOf(o[k])}`).join(",")}}`;
  }
  return String(v);
}

/** A JSON value as serde reads it back from yrs's `to_json`. */
function parse(text: string): Value {
  return JSON.parse(text) as Value;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function unhex(text: string): Uint8Array {
  if (text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) throw new Error(`not hex: ${text.slice(0, 80)}`);
  return new Uint8Array(Buffer.from(text, "hex"));
}

function field(v: Value | undefined, key: string): Value | undefined {
  return json.isObject(v) ? json.get(v, key) : undefined;
}

function has(v: Value | undefined, key: string): boolean {
  return json.isObject(v) && json.has(v, key);
}

function s(v: Value | undefined): string {
  if (typeof v !== "string") throw new Error(`expected a string, got ${JSON.stringify(v) ?? "nothing"}`);
  return v;
}

function arr(v: Value | undefined): Value[] {
  return Array.isArray(v) ? v : [];
}

function u64(v: Value | undefined): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    throw new Error(`expected an unsigned integer, got ${JSON.stringify(v) ?? "nothing"}`);
  }
  return v;
}

/** `String::from_utf16_lossy` of big-endian UTF-16 in hex: each lone surrogate becomes U+FFFD. */
function lossy(utf16Hex: string): string {
  const bytes = unhex(utf16Hex);
  const units: number[] = [];
  for (let i = 0; i + 1 < bytes.length; i += 2) units.push(((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0));
  const out: string[] = [];
  for (let i = 0; i < units.length; i++) {
    const u = units[i] ?? 0;
    const next = units[i + 1];
    if (u >= 0xd800 && u <= 0xdbff && next !== undefined && next >= 0xdc00 && next <= 0xdfff) {
      out.push(String.fromCharCode(u, next));
      i++;
    } else if (u >= 0xd800 && u <= 0xdfff) {
      out.push("\ufffd");
    } else {
      out.push(String.fromCharCode(u));
    }
  }
  return out.join("");
}

interface View {
  text: string;
  len: number | undefined;
  delta: Value | undefined;
  json: Value | undefined;
}

function yrsView(doc: Y.Doc, name: string, kind: string): View {
  switch (kind) {
    case "text":
      return textView(doc, name);
    case "xml":
      return { text: doc.getXmlFragment(name).toString(), len: undefined, delta: undefined, json: undefined };
    case "map": {
      const m = doc.getMap(name);
      const text = JSON.stringify(m.toJSON());
      return { text: "", len: undefined, delta: undefined, json: parse(text) };
    }
    default:
      throw new Error(`unknown root kind ${kind}`);
  }
}

function textView(doc: Y.Doc, name: string): View {
  const t = doc.getText(name);
  const ops = (t.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]).map((d) =>
    deltaOp(d.insert, d.attributes),
  );
  return { text: t.toString(), len: textLen(t), delta: normalizeDelta(ops), json: undefined };
}

/**
 * `Text::len` in the doc's offset unit. Utf16: yjs's own counter. Bytes: the live content in UTF-8 bytes, as yrs's
 * Bytes counter holds it (a string item counts its `str::len()`, any other countable item its length).
 */
function textLen(t: Y.Text): number {
  if (OFFSETS === "Utf16") return t.length;
  let n = 0;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- yjs exposes a Text's item list only as `_start`
  for (let item = t._start; item !== null; item = item.right) {
    if (item.deleted || !item.countable) continue;
    n += item.content instanceof Y.ContentString ? utf8Len(item.content.str) : item.length;
  }
  return n;
}

function offsetLen(str: string): number {
  return OFFSETS === "Bytes" ? utf8Len(str) : str.length;
}

// What `Text::len` must say for a JS delta: strings in the doc's offset unit, each embed counts one.
function expectedLen(delta: Value | undefined): number {
  let len = 0;
  for (const op of arr(delta)) {
    const insert = field(op, "insert");
    len += typeof insert === "string" ? offsetLen(insert) : 1;
  }
  return len;
}

function deltaOp(insert: unknown, attrs: Record<string, unknown> | undefined): Value {
  let ins: Value;
  if (typeof insert === "string") ins = insert;
  else if (insert instanceof Y.AbstractType) ins = `${insert.constructor.name}(${insert.toString()})`;
  else ins = parse(JSON.stringify(insert) ?? "null");
  const op: JsonObject = { insert: ins };
  if (attrs !== undefined && Object.keys(attrs).length > 0) {
    const a: JsonObject = {};
    for (const [k, v] of Object.entries(attrs)) json.set(a, k, parse(JSON.stringify(v) ?? "null"));
    json.set(op, "attributes", a);
  }
  return op;
}

// Adjacent string inserts with equal attributes are one run of text, however a delta happens to chunk them.
function normalizeDelta(ops: Iterable<Value>): Value {
  const out: JsonObject[] = [];
  for (const op of ops) {
    const last = out.at(-1);
    if (last !== undefined && mergeable(last, op)) {
      json.set(last, "insert", `${s(field(last, "insert"))}${s(field(op, "insert"))}`);
    } else {
      out.push(json.clone(op) as JsonObject);
    }
  }
  return out;
}

function mergeable(a: Value, b: Value): boolean {
  return (
    typeof field(a, "insert") === "string" &&
    typeof field(b, "insert") === "string" &&
    json.eq(field(a, "attributes"), field(b, "attributes"))
  );
}

// ---- comparisons against one JS doc ----

function checkRoots(doc: Y.Doc, roots: Value | undefined, ctx: string): void {
  for (const js of arr(roots)) {
    const name = s(field(js, "name"));
    checkRoot(yrsView(doc, name, s(field(js, "kind"))), js, `${ctx}, root ${name}`);
  }
}

// `raw_utf16`: the JS doc's own string holds lone surrogates (a local insert); its encoding and every peer have U+FFFD.
function checkRoot(view: View, js: Value, ctx: string): void {
  const text = field(js, "text");
  if (typeof text === "string") assertEq(view.text, text, `${ctx}: text`);
  const raw = field(js, "raw_utf16");
  if (typeof raw === "string") {
    assertEq(view.text, lossy(raw), `${ctx}: text vs the JS doc's UTF-16 with each lone surrogate as U+FFFD`);
  }
  if (has(js, "delta")) {
    const delta = field(js, "delta");
    assertEq(view.delta ?? null, normalizeDelta(arr(delta)), `${ctx}: delta`);
    const want = expectedLen(delta);
    if (view.len !== want) {
      WRONG_LEN.push(`${ctx}: ${OFFSETS} Text::len ${fmtOpt(view.len, String)}, text says ${want}`);
    }
  }
  if (has(js, "json")) {
    if (view.json === undefined) throw new Error(`${ctx}: map: no JSON read`);
    assertEq(view.json, field(js, "json"), `${ctx}: map`);
  }
}

function checkSv(doc: Y.Doc, jsHex: string, ctx: string, tally: Tally): void {
  const mine = Y.encodeStateVector(doc);
  const js = unhex(jsHex);
  tally.note("state vector", mine, js);
  assertEq(svMap(Y.decodeStateVector(mine)), svMap(Y.decodeStateVector(js)), `${ctx}: state vector`);
}

class Case {
  constructor(
    readonly updates: Uint8Array[],
    /** (root kind, root name, substring). */
    readonly expects: [string, string, string][],
  ) {}

  static new(fx: Value): Case {
    const updates = arr(field(fx, "updates")).map((u) => unhex(s(field(u, "hex"))));
    const kind = (root: string): string | undefined => {
      const r = arr(field(fx, "roots")).find((x) => field(x, "name") === root);
      return r === undefined ? undefined : s(field(r, "kind"));
    };
    const expects = arr(field(fx, "expect")).map((e): [string, string, string] => {
      const root = s(field(e, "root"));
      const k = kind(root);
      if (k === undefined) throw new Error(`expect names root ${root}, which the fixture lacks`);
      return [k, root, s(field(e, "contains"))];
    });
    return new Case(updates, expects);
  }

  update(k: number): Uint8Array {
    const u = this.updates[k];
    if (u === undefined) throw new Error(`update ${k} is out of range (${this.updates.length} updates)`);
    return u;
  }

  checkExpect(doc: Y.Doc, ctx: string): void {
    for (const [kind, root, contains] of this.expects) {
      const text = yrsView(doc, root, kind).text;
      if (!text.includes(contains)) {
        throw new Error(`${ctx}: root ${root} ${debugStr(text)} lacks ${debugStr(contains)}`);
      }
    }
  }
}

function replay(c: Case, js: Value, ctx: string, tally: Tally): Y.Doc {
  const doc = newDoc(u64(field(js, "client")));
  const checkpoints = arr(field(js, "checkpoints"));
  let next = 0;
  arr(field(js, "applied")).forEach((k, n) => {
    apply(doc, c.update(u64(k)));
    for (let cp = checkpoints[next]; cp !== undefined && field(cp, "after") === n + 1; cp = checkpoints[next]) {
      next += 1;
      const at = `${ctx} after ${n + 1} updates`;
      checkRoots(doc, field(cp, "roots"), at);
      checkSv(doc, s(field(cp, "sv")), at, tally);
    }
  });
  if (next < checkpoints.length) throw new Error(`${ctx}: a checkpoint past the applied updates`);
  return doc;
}

function checkDiffs(doc: Y.Doc, jsState: Uint8Array, js: Value, ctx: string, tally: Tally): void {
  for (const d of arr(field(js, "diffs"))) {
    const at = `${ctx}, diff from ${s(field(d, "label"))}`;
    const sv = unhex(s(field(d, "sv")));
    const jsUpdate = unhex(s(field(d, "update")));
    Y.decodeStateVector(sv); // `StateVector::decode_v1(&sv).unwrap()`: the fixture's sv must decode
    const mine = Y.encodeStateAsUpdate(doc, sv);
    assertDecodedEq("encodeStateAsUpdate(doc, sv)", mine, jsUpdate, at, tally);
    const diffHex = field(d, "diff_update");
    const jsDiff = diffHex === undefined ? jsUpdate : unhex(s(diffHex));
    const mineDiff = Y.diffUpdate(jsState, sv);
    assertDecodedEq("diffUpdate(state, sv)", mineDiff, jsDiff, at, tally);
  }
}

function checkReload(c: Case, state: Uint8Array, js: Value, ctx: string, tally: Tally): void {
  const jsState = unhex(s(field(js, "state")));
  const sources: [string, Uint8Array][] = [
    ["replay", state],
    ["yjs", jsState],
  ];
  for (const [from, bytes] of sources) {
    const at = `${ctx} reloaded from the ${from} full state`;
    const doc = newDoc(RELOAD_CLIENT);
    apply(doc, bytes);
    checkRoots(doc, field(js, "roots"), at);
    c.checkExpect(doc, at);
    assertDecodedEq("reloaded full state", fullState(doc), jsState, at, tally);
  }
}

function checkDoc(c: Case, js: Value, tally: Tally): void {
  const ctx = `doc ${JSON.stringify(field(js, "client") ?? null)}`;
  const doc = replay(c, js, ctx, tally);
  checkRoots(doc, field(js, "roots"), ctx);
  c.checkExpect(doc, ctx);
  checkSv(doc, s(field(js, "sv")), ctx, tally);
  const jsState = unhex(s(field(js, "state")));
  const state = fullState(doc);
  assertDecodedEq("encodeStateAsUpdate(doc)", state, jsState, ctx, tally);
  checkDiffs(doc, jsState, js, ctx, tally);
  checkReload(c, state, js, ctx, tally);
}

function resolve(fx: Value, c: Case, spec: string): Uint8Array {
  const at = (i: string): number => {
    if (!/^\d+$/.test(i)) throw new Error(`bad index ${i} in ${spec}`);
    return Number(i);
  };
  const docs = arr(field(fx, "docs"));
  const parts = spec.split(":");
  const [a, b, d] = parts;
  if (parts.length === 2 && a === "u" && b !== undefined) return c.update(at(b));
  if (parts.length === 2 && a === "state" && b !== undefined) return unhex(s(field(docs[at(b)], "state")));
  if (parts.length === 3 && a === "diff" && b !== undefined && d !== undefined) {
    return unhex(s(field(arr(field(docs[at(b)], "diffs"))[at(d)], "update")));
  }
  if (parts.length === 1 && a !== undefined) return unhex(a);
  throw new Error(`bad update reference ${spec}`);
}

function checkMerges(fx: Value, c: Case, tally: Tally): void {
  for (const m of arr(field(fx, "merges"))) {
    const inputs = arr(field(m, "inputs")).map((i) => resolve(fx, c, s(i)));
    const mine = Y.mergeUpdates(inputs);
    const ctx = `merge ${s(field(m, "label"))}`;
    assertDecodedEq("mergeUpdates", mine, resolve(fx, c, s(field(m, "update"))), ctx, tally);
  }
}

function checkCase(fx: Value): Tally {
  const c = Case.new(fx);
  const tally = new Tally();
  for (const js of arr(field(fx, "docs"))) checkDoc(c, js, tally);
  checkMerges(fx, c, tally);
  return tally;
}

// docs-qa split-fixtures.json: base + update into a peer; `yjs_text_utf16` lists code points (hex), despite its name.
function checkSplit(fx: Value): Tally {
  const tally = new Tally();
  const ctx = `split fixture ${debugStr(s(field(fx, "name")))}`;
  const doc = newDoc(SPLIT_PEER);
  apply(doc, unhex(s(field(fx, "base"))));
  apply(doc, unhex(s(field(fx, "update"))));
  const want = arr(field(fx, "yjs_text_utf16")).map((c) => s(c));
  assertEq(codePoints(doc), want, `${ctx}: text`);
  checkSv(doc, s(field(fx, "yjs_sv")), ctx, tally);
  const jsState = unhex(s(field(fx, "yjs_state")));
  const state = fullState(doc);
  assertDecodedEq("encodeStateAsUpdate(doc)", state, jsState, ctx, tally);
  const reloaded = newDoc(RELOAD_CLIENT);
  apply(reloaded, state);
  assertEq(codePoints(reloaded), want, `${ctx}: text reloaded from the replay's full state`);
  return tally;
}

function codePoints(doc: Y.Doc): string[] {
  const text = doc.getText("t").toString();
  const out: string[] = [];
  for (const c of text) out.push((c.codePointAt(0) ?? 0).toString(16));
  return out;
}

// ---- driver: each fixture on its own, so one failure does not hide the others ----

type Job = { kind: "Case"; path: string } | { kind: "Split"; fx: Value };

function check(job: Job): Tally {
  switch (job.kind) {
    case "Case":
      return checkCase(parse(readFileSync(job.path, "utf8")));
    case "Split":
      return checkSplit(job.fx);
  }
}

// A wrong `Text::len` is reported after every other comparison has run, so it cannot hide them.
function checkAll(job: Job): Tally {
  const tally = check(job);
  const wrong = WRONG_LEN;
  WRONG_LEN = [];
  if (wrong.length > 0) {
    throw new Error(`all else equals yjs, but Text::len is wrong at ${wrong.length} reads; first: ${wrong[0]}`);
  }
  return tally;
}

function jobs(dir: string): [string, Job][] {
  const files = readdirSync(dir).toSorted(json.cmpStr);
  const out: [string, Job][] = [];
  for (const name of files) {
    const file = path.join(dir, name);
    if (name === "split-fixtures.json") {
      const all = parse(readFileSync(file, "utf8"));
      for (const fx of arr(all)) out.push([`split-fixtures: ${s(field(fx, "name"))}`, { kind: "Split", fx }]);
    } else if (name.startsWith("case_") && name.endsWith(".json")) {
      out.push([name, { kind: "Case", path: file }]);
    }
  }
  return out;
}

function run(job: Job, kind: OffsetKind): { ok: Tally } | { err: string } {
  OFFSETS = kind;
  WRONG_LEN = [];
  const started = performance.now();
  let result: { ok: Tally } | { err: string };
  try {
    result = { ok: quietly(() => checkAll(job)) };
  } catch (e) {
    result = { err: e instanceof Error ? e.message : String(e) };
  }
  if (performance.now() - started > JOB_TIMEOUT_MS) result = { err: `no result within ${JOB_TIMEOUT_MS / 1000}s` };
  return result;
}

function short(e: string): string {
  return Array.from(e).slice(0, 600).join("").replaceAll("\n", " | ");
}

test("yrs_matches_yjs_where_text_is_split_inside_a_surrogate_pair", () => {
  const dir = path.join(import.meta.dir, "yjs_surrogate");
  const all = jobs(dir);
  expect(all.length >= 42, `expected the 29 generated fixtures and docs-qa's 13 splits, found ${all.length}`).toBe(
    true,
  );
  const total = new Tally();
  const failed: string[] = [];
  for (const [mode, kind] of MODES) {
    for (const [name, job] of all) {
      const r = run(job, kind);
      if ("ok" in r) {
        total.add(r.ok);
        console.error(`pass ${mode} ${name}`);
      } else {
        console.error(`FAIL ${mode} ${name}: ${short(r.err)}`);
        failed.push(`${mode} ${name}`);
      }
    }
  }
  for (const kind of [...total.counts.keys()].toSorted(json.cmpStr)) {
    const c = total.counts.get(kind);
    if (c !== undefined) console.error(`byte-equal ${kind}: ${c.byteEqual}/${c.total}`);
  }
  expect(failed, `${failed.length} fixtures differ from yjs: ${JSON.stringify(failed, null, 4)}`).toEqual([]);
}, 1_800_000);

/** Every fixture still hashes to its line in `SHA256SUMS`, and every fixture has one. */
test("fixtures_match_their_sums", () => {
  const dir = path.join(import.meta.dir, "yjs_surrogate");
  const sums = readFileSync(path.join(dir, "SHA256SUMS"), "utf8");
  const listed = new Map<string, string>();
  for (const line of sums.split("\n")) {
    const at = line.indexOf("  ");
    if (at < 0) continue;
    listed.set(line.slice(at + 2), line.slice(0, at));
  }
  const seen = new Set<string>();
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json") || name.startsWith("package")) continue;
    const got = createHash("sha256").update(readFileSync(path.join(dir, name))).digest("hex");
    expect(listed.get(name), name).toBe(got);
    seen.add(name);
  }
  expect(seen.size, "SHA256SUMS lists a fixture that is gone").toBe(listed.size);
});
