// YJS-STACK properties: the depth index matches the engine on random multi-client documents.
// It also matches its own rebuild from a snapshot.
// The scanner stays linear and iterative on mutated and crafted updates and refuses what the engine cannot hold.
//
// The Rust original used yrs as the engine and oracle.
// This port uses Yjs 13.6.33, the engine this server applies updates with; both read lib0-v1 updates.
// Every random case is seeded by `ROOM_DEPTH_SEED`, and `ROOM_DEPTH_SOAK=10` multiplies every case count.

import { describe, expect, test } from "bun:test";
import * as Y from "yjs";

import { Depths, MAX_NESTING, MAX_VALUE_DEPTH, Refusal } from "../depth.ts";

// Knobs and the seeded generator

/** Multiplies every case count (`ROOM_DEPTH_SOAK=10` runs a 10x soak). */
function soak(): number {
  const n = Number.parseInt(process.env.ROOM_DEPTH_SOAK ?? "", 10);
  return Number.isFinite(n) && n > 1 ? n : 1;
}

/** Base seed of every random case (`ROOM_DEPTH_SEED`). */
function baseSeed(): bigint {
  const v = process.env.ROOM_DEPTH_SEED;
  if (v !== undefined) {
    try {
      return BigInt.asUintN(64, BigInt(v));
    } catch {
      // the default below
    }
  }
  return 0x0d15ea5en;
}

const MASK64 = (1n << 64n) - 1n;

/** A small seeded generator (xoshiro128**, seeded through SplitMix64), standing in for rand's `SmallRng`. */
class Rng {
  private s: Uint32Array;

  constructor(seed: bigint) {
    let x = seed & MASK64;
    const next = (): bigint => {
      x = (x + 0x9e3779b97f4a7c15n) & MASK64;
      let z = x;
      z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
      z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
      return z ^ (z >> 31n);
    };
    const a = next();
    const b = next();
    this.s = new Uint32Array([Number(a & 0xffffffffn), Number(a >> 32n), Number(b & 0xffffffffn), Number(b >> 32n)]);
    if (this.s.every((v) => v === 0)) this.s[0] = 1;
  }

  nextU32(): number {
    const s = this.s as Uint32Array & { 0: number; 1: number; 2: number; 3: number };
    const result = Math.imul(rotl(Math.imul(s[1], 5), 7), 9) >>> 0;
    const t = s[1] << 9;
    s[2] ^= s[0];
    s[3] ^= s[1];
    s[1] ^= s[2];
    s[0] ^= s[3];
    s[2] ^= t;
    s[3] = rotl(s[3], 11);
    return result;
  }

  /** A float in [0, 1) with 53 random bits. */
  random(): number {
    return ((this.nextU32() >>> 5) * 67108864 + (this.nextU32() >>> 6)) / 9007199254740992;
  }

  /** An integer in [lo, hi). */
  range(lo: number, hi: number): number {
    if (hi <= lo) throw new Error(`empty range ${lo}..${hi}`);
    const width = hi - lo;
    return lo + Math.min(Math.floor(this.random() * width), width - 1);
  }

  /** An integer in [lo, hi]. */
  rangeIncl(lo: number, hi: number): number {
    return this.range(lo, hi + 1);
  }

  bool(p: number): boolean {
    return this.random() < p;
  }

  u8(): number {
    return this.nextU32() & 0xff;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.range(0, items.length)] as T;
  }
}

function rotl(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const hexes = (updates: Uint8Array[]): string => updates.map(hex).join(" ");
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const show = (r: Refusal | null): string => (r === null ? "Ok" : Refusal.debug(r));

// The scanner, timed: the linear bound and the absence of recursion (no stack budget in JS; deep inputs prove it)

/** One scanner run: the refusal (if any) and the best of three timings (ns). */
interface Probe {
  result: Refusal | null;
  ns: number;
}

function timed(depths: Depths, bytes: Uint8Array): Probe {
  let best = Number.POSITIVE_INFINITY;
  let result: Refusal | null = null;
  for (let i = 0; i < 3; i++) {
    const t = performance.now();
    result = depths.admit([bytes]);
    best = Math.min(best, (performance.now() - t) * 1e6);
  }
  return { result, ns: best };
}

/** The linear bound every scan must meet: 2 µs per byte plus 50 µs. */
function withinBound(p: Probe, len: number): boolean {
  return p.ns <= 2_000 * len + 50_000;
}

const Scanner = {
  /** A scan held to the linear bound (re-measured up to four times first: the box is shared). */
  bounded(depths: Depths, bytes: Uint8Array): Probe {
    let p = timed(depths, bytes);
    for (let i = 0; i < 4 && !withinBound(p, bytes.length); i++) p = timed(depths, bytes);
    if (!withinBound(p, bytes.length)) {
      throw new Error(`${p.ns} ns for ${bytes.length} bytes: ${hex(bytes).slice(0, 200)}`);
    }
    return p;
  },
};

// Hand-made lib0-v1 updates (for inputs no client would produce)

const TYPE = 7;
const ANY = 8;
const STRING = 4;
const EMBED = 5;
const JSON_CONTENT = 2;
const ARRAY_REF = 0;
const XML_ELEMENT_REF = 3;
const HAS_ORIGIN = 0b1000_0000;
const HAS_RIGHT_ORIGIN = 0b0100_0000;

/** `(client, clock)` of one element. */
type Pos = [number, number];

/** A growable byte buffer with lib0's writers, which yrs shares. */
class Bytes {
  data: number[] = [];

  u8(b: number): this {
    this.data.push(b & 0xff);
    return this;
  }

  /** An unsigned LEB128 var int. */
  varU(n: number): this {
    let v = n;
    while (v > 0x7f) {
      this.data.push(0x80 | (v % 128));
      v = Math.floor(v / 128);
    }
    this.data.push(v);
    return this;
  }

  string(s: string): this {
    const utf8 = new TextEncoder().encode(s);
    this.varU(utf8.length);
    return this.all(utf8);
  }

  all(bytes: ArrayLike<number>): this {
    for (let i = 0; i < bytes.length; i++) this.data.push(bytes[i] as number);
    return this;
  }

  done(): Uint8Array {
    return Uint8Array.from(this.data);
  }
}

/** Where a hand-made item goes: a root by name, an explicit parent, or between an origin and a right origin. */
type At = { root: string } | { parent: Pos } | { between: [Pos | null, Pos | null] };

function item(at: At, content: number, body: ArrayLike<number>): Uint8Array {
  const b = new Bytes();
  if ("root" in at) {
    b.u8(content).varU(1).string(at.root);
  } else if ("parent" in at) {
    b.u8(content).varU(0);
    writeId(b, at.parent);
  } else {
    const [o, r] = at.between;
    b.u8(content | (o === null ? 0 : HAS_ORIGIN) | (r === null ? 0 : HAS_RIGHT_ORIGIN));
    writeId(b, o);
    writeId(b, r);
  }
  return b.all(body).done();
}

function writeId(b: Bytes, id: Pos | null): void {
  if (id !== null) b.varU(id[0]).varU(id[1]);
}

/** One client's items from `clock`, with an empty delete set. */
function update(client: number, clock: number, items: Uint8Array[]): Uint8Array {
  return updateOf([[client, clock, items]]);
}

/** Several clients' items (each from its clock), with an empty delete set. */
function updateOf(clients: [number, number, Uint8Array[]][]): Uint8Array {
  const u = new Bytes().varU(clients.length);
  for (const [client, clock, items] of clients) {
    u.varU(items.length).varU(client).varU(clock);
    for (const i of items) u.all(i);
  }
  return u.varU(0).done();
}

function arrayType(): Uint8Array {
  return Uint8Array.of(ARRAY_REF);
}

function elementType(tag: string): Uint8Array {
  return new Bytes().u8(XML_ELEMENT_REF).string(tag).done();
}

/** One Any value: `levels` arrays of one element each around a null (tags 117 + len 1, then 126). */
function nestedAny(levels: number): Uint8Array {
  const b = new Uint8Array(2 * levels + 2);
  b[0] = 1;
  for (let i = 0; i < levels; i++) {
    b[1 + 2 * i] = 117;
    b[2 + 2 * i] = 1;
  }
  b[1 + 2 * levels] = 126;
  return b;
}

/** `n` XmlElements, each inside the one before, the first in root `x`: a chain `n` deep. */
function elementChain(client: number, n: number): Uint8Array {
  const items = [item({ root: "x" }, TYPE, elementType("q"))];
  for (let k = 1; k < n; k++) items.push(item({ parent: [client, k - 1] }, TYPE, elementType("q")));
  return update(client, 0, items);
}

function stringBody(s: string): Uint8Array {
  return new Bytes().string(s).done();
}

// The server side, as the room drives it: admit, apply, record what the transaction produced

const SERVER = 1;

type StateVector = Map<number, number>;

/** A document with a fixed client id (Yjs counts text in UTF-16, as the rooms' yrs docs did). */
function newDoc(client: number): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = client;
  return doc;
}

type Sink = Uint8Array[];

function observed(doc: Y.Doc): Sink {
  const sink: Sink = [];
  doc.on("update", (u: Uint8Array) => {
    sink.push(u);
  });
  return sink;
}

function drain(sink: Sink): Uint8Array[] {
  return sink.splice(0, sink.length);
}

function stateVector(doc: Y.Doc): StateVector {
  return Y.decodeStateVector(Y.encodeStateVector(doc));
}

function sameSv(a: StateVector, b: StateVector): boolean {
  if (a.size !== b.size) return false;
  for (const [c, n] of a) if (b.get(c) !== n) return false;
  return true;
}

function pending(doc: Y.Doc): boolean {
  return doc.store.pendingStructs !== null;
}

class Server {
  constructor(
    readonly doc: Y.Doc,
    public depths: Depths,
    readonly produced: Sink,
  ) {}

  static new(): Server {
    return Server.load(null, new Depths());
  }

  /** A copy of a server: its snapshot applied to a fresh doc, its index as it was. */
  static load(snapshot: Uint8Array | null, depths: Depths): Server {
    const doc = newDoc(SERVER);
    if (snapshot !== null) Y.applyUpdate(doc, snapshot);
    return new Server(doc, depths, observed(doc));
  }

  /** `apply_all` + `apply_local`: refused, or applied with nothing left pending and recorded. */
  offer(updates: Uint8Array[]): Refusal | null {
    const refusal = this.depths.admit(updates);
    if (refusal !== null) return refusal;
    let waits: boolean;
    try {
      waits = this.apply(updates);
    } catch (e) {
      throw new Error(`the engine refused an admitted update: ${String(e)}: ${hexes(updates)}`, { cause: e });
    }
    if (waits) throw new Error(`an admitted update left the engine waiting: ${hexes(updates)}`);
    const r = this.record();
    if (r !== null) throw new Error(`the produced update was refused: ${show(r)}`);
    return null;
  }

  /** Applies in one transaction; whether the engine keeps blocks pending. */
  apply(updates: Uint8Array[]): boolean {
    this.doc.transact(() => {
      for (const u of updates) Y.applyUpdate(this.doc, u);
    });
    return pending(this.doc);
  }

  record(): Refusal | null {
    const r = this.recordProduced();
    return r === null ? null : r[0];
  }

  /** Records what the last transaction produced; a refusal comes with those bytes. */
  recordProduced(): [Refusal, Uint8Array] | null {
    const produced = drain(this.produced);
    if (produced.length === 0) return null;
    const one = produced.length === 1 ? (produced[0] as Uint8Array) : Y.mergeUpdates(produced);
    const r = this.depths.record(one);
    return r === null ? null : [r, one];
  }

  snapshot(): Uint8Array {
    return Y.encodeStateAsUpdate(this.doc);
  }

  sv(): StateVector {
    return stateVector(this.doc);
  }

  rebuilt(): Depths {
    const rebuilt = new Depths();
    const r = rebuilt.record(this.snapshot());
    if (r !== null) throw new Error(`the snapshot was refused: ${show(r)}`);
    return rebuilt;
  }
}

// The engine as the oracle: walk the document and compare every depth it shows with the index

const ROOTS = ["m", "a", "t", "x"] as const;

type Out = unknown;
type Branch = Y.AbstractType<unknown>;

function roots(doc: Y.Doc): Out[] {
  return [doc.getMap(ROOTS[0]), doc.getArray(ROOTS[1]), doc.getText(ROOTS[2]), doc.getXmlFragment(ROOTS[3])];
}

function branchOf(out: Out): Branch | null {
  return out instanceof Y.AbstractType ? (out as Branch) : null;
}

/** Everything a shared type holds as the engine lists it: sequence items, map values, embeds, XML children and attributes. */
function children(node: Out): Out[] {
  if (node instanceof Y.Array) return node.toArray();
  if (node instanceof Y.Map) return byKey(Array.from(node.entries()));
  if (node instanceof Y.XmlText) return [...embeds(node), ...byKey(Object.entries(node.getAttributes()))];
  if (node instanceof Y.Text) return embeds(node);
  if (node instanceof Y.XmlElement) {
    return [...node.toArray(), ...byKey(Object.entries(node.getAttributes()))];
  }
  if (node instanceof Y.XmlFragment) return node.toArray();
  return [];
}

// Map values in key order, so a seed picks the same edits on every run.
function byKey(entries: [string, Out][]): Out[] {
  return entries.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v);
}

function embeds(t: Y.Text): Out[] {
  return (t.toDelta() as { insert: Out }[]).map((d) => d.insert);
}

// Yjs keeps a type's own item and its sequence length in underscored fields.
function itemOf(b: Branch): Y.Item | null {
  return (b as unknown as { ["_item"]: Y.Item | null })["_item"];
}

function lengthOf(b: Branch): number {
  return (b as unknown as { ["_length"]: number })["_length"];
}

function nestedId(b: Branch): Y.ID {
  const it = itemOf(b);
  if (it === null) throw new Error("a root listed as a child");
  return it.id;
}

/** What a walk compared: exact matches, index deeper (over) or shallower/unknown (under) than the engine. */
interface Seen {
  types: number;
  elements: number;
  items: number;
  collected: number;
  over: number;
  under: number;
  deepest: number;
}

function seen(): Seen {
  return { types: 0, elements: 0, items: 0, collected: 0, over: 0, under: 0, deepest: 0 };
}

function addSeen(into: Seen, o: Seen): void {
  into.types += o.types;
  into.elements += o.elements;
  into.items += o.items;
  into.collected += o.collected;
  into.over += o.over;
  into.under += o.under;
  into.deepest = Math.max(into.deepest, o.deepest);
}

class Check {
  seen = seen();
  first: string | null = null;
  private memo = new Map<Branch, number>();

  constructor(
    readonly doc: Y.Doc,
    readonly depths: Depths,
  ) {}

  compare(what: string, client: number, clock: number, engine: number): void {
    const index = this.depths.containerDepth(client, clock);
    if (index === engine) return;
    if (index !== null && index > engine) this.seen.over += 1;
    else this.seen.under += 1;
    this.first ??= `${what} ${client}#${clock}: index ${index}, engine ${engine}`;
  }

  /** Every live shared type T at own depth d: `container_depth(T) + 1 == d`; sampled sequence elements too. */
  types(): void {
    const stack: [Out, number][] = roots(this.doc).map((o) => [o, 0]);
    for (;;) {
      const top = stack.pop();
      if (top === undefined) return;
      const [node, own] = top;
      for (const child of children(node)) {
        const b = branchOf(child);
        if (b === null) continue;
        const id = nestedId(b);
        this.compare("type", id.client, id.clock, own);
        this.seen.types += 1;
        this.seen.deepest = Math.max(this.seen.deepest, own + 1);
        stack.push([child, own + 1]);
      }
      this.elements(branchOf(node) as Branch, own);
    }
  }

  // The item at sampled indices of a sequence (a relative position gives its exact clock), as the engine lists them.
  private elements(branch: Branch, own: number): void {
    const len = lengthOf(branch);
    const step = Math.max(Math.floor(len / 48), 1);
    for (let i = 0; i < len; i += step) {
      const at = Y.createRelativePositionFromTypeIndex(branch, i, 0);
      if (at.item === null) continue;
      this.compare("element", at.item.client, at.item.clock, own);
      this.seen.elements += 1;
    }
  }

  /** Every clock the engine holds: the depth of the type its item points to as parent (collected blocks have none). */
  clocks(): void {
    for (const [client, structs] of this.doc.store.clients) {
      for (const s of structs) {
        if (!(s instanceof Y.Item) || !(s.parent instanceof Y.AbstractType)) {
          this.seen.collected += s.length;
          continue;
        }
        const depth = this.ownDepth(s.parent as Branch);
        for (let k = 0; k < s.length; k++) {
          this.compare("item", client, s.id.clock + k, depth);
          this.seen.items += 1;
        }
      }
    }
  }

  /** Own depth of a type by its parent pointers (root 0), climbing iteratively. */
  ownDepth(branch: Branch): number {
    return ownDepth(branch, this.memo);
  }
}

function ownDepth(branch: Branch, memo: Map<Branch, number>): number {
  const path: Branch[] = [];
  let at: Branch = branch;
  let base = 0;
  for (;;) {
    const it = itemOf(at);
    if (it === null) break;
    const known = memo.get(at);
    if (known !== undefined) {
      base = known;
      break;
    }
    path.push(at);
    const parent = it.parent;
    if (!(parent instanceof Y.AbstractType)) throw new Error(`type ${it.id.client}#${it.id.clock} has no parent`);
    at = parent as Branch;
  }
  for (let k = path.length - 1; k >= 0; k--) memo.set(path[k] as Branch, base + (path.length - k));
  return path.length === 0 ? base : (memo.get(path[0] as Branch) as number);
}

/** The parent type of the item holding `id`, or null when it is collected or unknown. */
function parentOf(doc: Y.Doc, [client, clock]: Pos): Branch | null {
  if (clock >= Y.getState(doc.store, client)) return null;
  const s = Y.getItem(doc.store, Y.createID(client, clock));
  return s instanceof Y.Item && s.parent instanceof Y.AbstractType ? (s.parent as Branch) : null;
}

/** Walks the server's document: every type, sampled elements, then every clock. */
function check(doc: Y.Doc, depths: Depths): [Seen, string | null] {
  const c = new Check(doc, depths);
  c.types();
  c.clocks();
  return [c.seen, c.first];
}

function assertExact(doc: Y.Doc, depths: Depths, context: string): Seen {
  const [s, first] = check(doc, depths);
  if (first !== null) throw new Error(`${context}: scanner depth != engine depth: ${first}`);
  return s;
}

/** The deepest type the engine holds, by parent pointers. */
function deepestContainer(doc: Y.Doc): number {
  const memo = new Map<Branch, number>();
  let deepest = 0;
  for (const structs of doc.store.clients.values()) {
    for (const s of structs) {
      if (s instanceof Y.Item && s.parent instanceof Y.AbstractType) {
        deepest = Math.max(deepest, ownDepth(s.parent as Branch, memo));
      }
    }
  }
  return deepest;
}

// (4) Crafted deep inputs: refused with the right reason, never crashed, never recursing

function expectScan(depths: Depths, bytes: Uint8Array, want: Refusal | null, what: string): Probe {
  const p = Scanner.bounded(depths, bytes);
  expect({ what, result: p.result }).toEqual({ what, result: want });
  console.error(`crafted ${what}: ${bytes.length} bytes, ${show(p.result)} in ${Math.round(p.ns / 1000)} µs`);
  return p;
}

/** Applies an admitted update on a fresh server and returns the deepest type the engine then holds. */
function engineHolds(bytes: Uint8Array): number {
  const s = Server.new();
  expect(s.offer([bytes])).toBeNull();
  return assertExact(s.doc, s.depths, "crafted").deepest;
}

const tooDeep = (depth: number): Refusal => ({ kind: "TooDeep", depth });
/** Any Malformed refusal: its text is the reader's or the library's. */
const MALFORMED: Refusal = { kind: "Malformed", what: expect.any(String) as never };

/** An Any value `levels` arrays deep in root `a`. */
function deepAny(levels: number): Uint8Array {
  return update(9, 0, [item({ root: "a" }, ANY, nestedAny(levels))]);
}

function subdoc(): Uint8Array {
  const doc = newDoc(5);
  const a = doc.getArray("a");
  const before = Y.encodeStateVector(doc);
  a.insert(0, [new Y.Doc()]);
  return Y.encodeStateAsUpdate(doc, before);
}

function jsonEmbed(levels: number): Uint8Array {
  const json = "[".repeat(levels) + "]".repeat(levels);
  return update(9, 0, [item({ root: "t" }, EMBED, stringBody(json))]);
}

/** One local transaction of `doc`, as the update it produced. */
function edit(doc: Y.Doc, f: () => void): Uint8Array {
  const before = Y.encodeStateVector(doc);
  doc.transact(f);
  return Y.encodeStateAsUpdate(doc, before);
}

/** Arrays nested `levels` deep in root `b`; the deepest one. */
function nestArrays(doc: Y.Doc, levels: number): Y.Array<unknown> {
  let at = new Y.Array<unknown>();
  doc.getArray<unknown>("b").insert(0, [at]);
  for (let k = 1; k < levels; k++) {
    const inner = new Y.Array<unknown>();
    at.insert(0, [inner]);
    at = inner;
  }
  return at;
}

function firstId(branch: Branch): Pos {
  const at = Y.createRelativePositionFromTypeIndex(branch, 0, 0);
  if (at.item === null) throw new Error("an empty sequence");
  return [at.item.client, at.item.clock];
}

/**
 * The three engine paths for arrays nested `levels` deep: live apply, delete of the outer array, and load.
 * A load is a fresh doc from the stored state. Returns the scanner's verdict and the engine's depth.
 */
function enginePaths(levels: number): [number | Refusal, number] {
  const src = newDoc(5);
  const insert = edit(src, () => {
    nestArrays(src, levels).push(["r"]);
  });
  const depths = new Depths();
  const r = depths.record(insert);
  const scanned = r === null ? depths.maxDepth() : r;
  const depth = deepestContainer(src);
  const del = edit(src, () => src.getArray("b").delete(0, 1));
  const doc = newDoc(SERVER);
  Y.applyUpdate(doc, insert);
  Y.applyUpdate(doc, del);
  const state = Y.encodeStateAsUpdate(doc);
  const loaded = newDoc(SERVER);
  Y.applyUpdate(loaded, state);
  loaded.destroy();
  return [scanned, depth];
}

/** An array placed at `first`, then `levels` arrays each inside the one before, then a string in the last. */
function chainFrom(client: number, clock: number, first: At, levels: number): Uint8Array[] {
  const items = [item(first, TYPE, arrayType())];
  for (let k = 0; k < levels; k++) items.push(item({ parent: [client, clock + k] }, TYPE, arrayType()));
  items.push(item({ parent: [client, clock + levels] }, STRING, stringBody("r")));
  return items;
}

/** Chains in `groups`, each placed between `origin` and the string at the bottom of the chain before. */
function resets(client: number, origin: Pos, right: Pos, groups: number, levels: number): Uint8Array {
  const items: Uint8Array[] = [];
  let r = right;
  for (let g = 0; g < groups; g++) {
    const clock = items.length;
    items.push(...chainFrom(client, clock, { between: [origin, r] }, levels));
    r = [client, items.length - 1];
  }
  return update(client, 0, items);
}

/** The evidence for a repro the scanner admits: how deep the engine nests it, and the bytes. */
function refuseOrReport(server: Server, setup: Uint8Array[], attack: Uint8Array): void {
  if (server.depths.admit([attack]) !== null) return;
  const copy = Server.load(server.snapshot(), server.depths.clone());
  copy.apply([attack]);
  const deepest = deepestContainer(copy.doc);
  throw new Error(
    `the scanner admits it, the engine nests it ${deepest} deep\nsetup:\n  ${setup.map(hex).join("\n  ")}\nattack:\n  ${hex(attack)}`,
  );
}

/** The server after: root `b` nested 63 deep holding "r", root `a` holding an array with "e", then that array
 * deleted. The engine collects "e" while the index, which never sees collection, still places it. */
function collectedOrigin(): [Server, Uint8Array[], [Pos, Pos]] {
  const doc = newDoc(11);
  let e: Pos = [0, 0];
  let r: Pos = [0, 0];
  const build = edit(doc, () => {
    const deepest = nestArrays(doc, 63);
    deepest.insert(0, ["r"]);
    r = firstId(deepest as unknown as Branch);
    const held = new Y.Array<unknown>();
    doc.getArray<unknown>("a").insert(0, [held]);
    held.insert(0, ["e"]);
    e = firstId(held as unknown as Branch);
  });
  const del = edit(doc, () => doc.getArray("a").delete(0, 1));
  const server = Server.new();
  expect(server.offer([build])).toBeNull();
  expect(server.offer([del])).toBeNull();
  return [server, [build, del], [e, r]];
}

/** The server after: root `b` nested 63 deep, then root `a` holding a text "abc" (the client's last clocks), then
 * that text deleted (the engine collects "abc"). */
function collectedTail(): [Server, Uint8Array[], Pos] {
  const doc = newDoc(13);
  let deep: Pos = [0, 0];
  const build = edit(doc, () => {
    const deepest = nestArrays(doc, 63);
    const id = nestedId(deepest as Branch);
    deep = [id.client, id.clock];
    doc.getArray<unknown>("a").insert(0, [new Y.Text("abc")]);
  });
  const del = edit(doc, () => doc.getArray("a").delete(0, 1));
  const server = Server.new();
  expect(server.offer([build])).toBeNull();
  expect(server.offer([del])).toBeNull();
  return [server, [build, del], deep];
}

/** `u` (an update with an empty delete set) deleting `len` clocks of `client` from `clock`. */
function withDelete(u: Uint8Array, [client, clock]: Pos, len: number): Uint8Array {
  expect(u[u.length - 1]).toBe(0);
  const b = new Bytes().all(u.subarray(0, u.length - 1));
  for (const n of [1, client, 1, clock, len]) b.varU(n);
  return b.done();
}

/** Whether the engine's own snapshot lists every clock its state vector claims (a surrogate pair split breaks it). */
function encodesItsOwnClocks(server: Server): boolean {
  const listed = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(server.snapshot()));
  return sameSv(listed, server.sv());
}

const LONG = 600_000; // ms, for the long property tests

describe("room depth: crafted inputs and repros", () => {
  test("crafted deep inputs are refused not crashed", () => {
    const empty = new Depths();
    expectScan(empty, deepAny(1_000_000), tooDeep(MAX_VALUE_DEPTH + 1), "1,000,000-deep Any array");
    expectScan(empty, deepAny(MAX_VALUE_DEPTH), null, "Any 128 deep");
    // the engine takes the 128-deep value
    expect(engineHolds(deepAny(MAX_VALUE_DEPTH))).toBe(0);
    expectScan(empty, deepAny(MAX_VALUE_DEPTH + 1), tooDeep(MAX_VALUE_DEPTH + 1), "Any 129 deep");
    const atBound = MAX_NESTING + 1;
    expectScan(empty, elementChain(9, 10_000), tooDeep(atBound), "10,000-deep XmlElement chain");
    expectScan(empty, elementChain(9, 100_000), tooDeep(atBound), "100,000-deep XmlElement chain");
    expectScan(empty, elementChain(9, MAX_NESTING), null, "XmlElement chain 64 deep");
    expect(engineHolds(elementChain(9, MAX_NESTING))).toBe(MAX_NESTING);
    expectScan(empty, elementChain(9, MAX_NESTING + 1), tooDeep(atBound), "chain 65 deep");
    const chain = elementChain(9, 3);
    const trailing = new Uint8Array(chain.length + 1);
    trailing.set(chain);
    expectScan(empty, trailing, { kind: "Malformed", what: "trailing bytes after the update" }, "trailing bytes");
    expectScan(empty, subdoc(), { kind: "Unsupported", what: "subdocuments" }, "a subdocument");
  });

  /**
   * JSON values such as embeds and format attributes go through serde_json in yrs, and its limit bounds them.
   * On yrs 0.28, 127 levels parse and 128 do not. The scanner holds that line.
   */
  test("json values stop at serde jsons limit", () => {
    expectScan(new Depths(), jsonEmbed(64), null, "JSON embed 64 deep");
    for (const [levels, parses] of [
      [127, true],
      [128, false],
      [100_000, false],
    ] as const) {
      const bytes = jsonEmbed(levels);
      const admitted = new Depths().admit([bytes]);
      expect({ levels, admitted: admitted === null }).toEqual({ levels, admitted: parses });
      // what the scanner admits, the engine reads
      if (admitted === null) expect(() => Y.decodeUpdate(bytes)).not.toThrow();
    }
  });

  /**
   * The scanner's depth is what the engine recurses on. Apply, delete and load all run on a document of depth N.
   * The depth matches at and below the bound and is refused past it.
   */
  test(
    "the engine recursion follows the scanner depth",
    () => {
      const bound = MAX_NESTING;
      for (const levels of [8, bound - 1, bound]) {
        const [scanned, depth] = enginePaths(levels);
        // scanner and engine count the same levels
        expect(scanned).toBe(depth);
      }
      for (const levels of [bound + 1, 512, 2048]) {
        const [scanned, depth] = enginePaths(levels);
        expect({ depth, scanned }).toEqual({ depth, scanned: tooDeep(MAX_NESTING + 1) });
      }
    },
    LONG,
  );

  /** The engine places an item whose origin it collected by its right origin (yrs) or collects it (Yjs); the index
   * must not count it by the origin alone. */
  test("an origin yrs collected cannot hide depth", () => {
    const [server, setup, [e, r]] = collectedOrigin();
    // the engine collected e
    expect(parentOf(server.doc, e)).toBeNull();
    // the index still places e
    expect(server.depths.containerDepth(e[0], e[1])).toBe(1);
    refuseOrReport(server, setup, resets(12, e, r, 1, 1));
    refuseOrReport(server, setup, resets(12, e, r, 160, 62));
    expect(server.depths.admit([resets(12, e, r, 1, 1)])).toEqual(tooDeep(MAX_NESTING + 1));
    // 64 deep is fine
    expect(server.depths.admit([resets(12, e, r, 1, 0)])).toBeNull();
  });

  /**
   * The engine splits a struct that overlaps what the server has, and the new part keeps the explicit parent.
   * When the stored part was collected, yrs lands the new part in that parent, and Yjs throws mid-apply.
   * The depth refusal still comes first. What yrs took is refused as Yjs reads it.
   */
  test("a split struct cannot hide depth", () => {
    const [server, setup, deep] = collectedTail();
    const end = server.sv().get(13) as number;
    const split = item({ parent: deep }, STRING, stringBody("xyzw"));
    const attack = (levels: number) => {
      const reset = chainFrom(14, 0, { between: [[13, end + 1], null] }, levels);
      return updateOf([
        [13, end - 2, [split]],
        [14, 0, reset],
      ]);
    };
    refuseOrReport(server, setup, attack(1));
    expect(server.depths.admit([attack(1)])).toEqual(tooDeep(MAX_NESTING + 1));
    // 64 deep was fine for yrs; Yjs cannot continue a collected element
    expect(server.depths.admit([attack(0)])).toEqual({
      kind: "Malformed",
      what: "a continued element placed apart from what the document holds of it",
    });
    expect(() => Server.load(server.snapshot(), server.depths.clone()).apply([attack(0)])).toThrow();
  });

  /**
   * yrs reads JSON content of `len + 1` strings after reserving `len as i32 as usize` slots.
   * A length over i32::MAX fails its decode. Yjs cannot read it either, so the scanner refuses it.
   */
  test("json content longer than an i32 is refused like yrs", () => {
    for (const len of [0x8000_0000, 0xffff_ffff]) {
      const body = new Bytes().varU(len).done();
      const bytes = update(9, 0, [item({ root: "a" }, JSON_CONTENT, body)]);
      expect(() => Y.decodeUpdate(bytes)).toThrow();
      const admitted = new Depths().admit([bytes]);
      expect(admitted).toEqual(MALFORMED);
    }
  });

  /**
   * yrs keeps a block list for every client an update lists, even one with no blocks or only empty items.
   * It then unwraps the list's first block when trimming clocks the document has, a panic that poisoned the room.
   * Yjs's apply keeps only a client's last list, so the refusal stays.
   */
  test("a client listed without a block is refused", () => {
    const server = Server.new();
    expect(server.offer([update(5, 0, [item({ root: "t" }, STRING, stringBody("abc"))])])).toBeNull();
    const noValues = new Bytes().varU(0).done();
    for (const bytes of [update(5, 3, [item({ parent: [5, 0] }, ANY, noValues)]), update(5, 3, [])]) {
      expect(server.depths.admit([bytes])).toEqual(MALFORMED);
    }
  });

  /** A delete ending inside a surrogate pair splits it as Yjs does: each half becomes U+FFFD. */
  test("a split surrogate pair reads back as yjs does", () => {
    const nul = [1, 126];
    const items = [
      item({ root: "t" }, STRING, stringBody("𝄞x")),
      item({ root: "a" }, ANY, nul),
      item({ between: [null, [5, 3]] }, ANY, nul),
    ];
    const bytes = withDelete(update(5, 0, items), [5, 0], 1);
    const server = Server.new();
    // a valid update
    expect(server.depths.admit([bytes])).toBeNull();
    // the engine applies all of it
    expect(server.apply([bytes])).toBe(false);
    // the engine lists every clock it holds
    expect(encodesItsOwnClocks(server)).toBe(true);
    // the index places what the engine produced
    expect(server.recordProduced()).toBeNull();
    // the kept half reads as Yjs shows it
    expect(server.doc.getText("t").toString()).toBe("\u{FFFD}x");
    const reloaded = Server.new();
    // the stored state reloads whole
    expect(reloaded.apply([server.snapshot()])).toBe(false);
    expect(reloaded.doc.getText("t").toString()).toBe("\u{FFFD}x");
  });

  /** Not fixed, as the index does not know which elements are types: an item whose explicit parent is a plain
   * element passes the scanner. yrs answered with an InvalidParent error; Yjs collects the item. Never a crash. */
  test("a parent that is not a type is an error not a crash", () => {
    const server = Server.new();
    expect(server.offer([update(5, 0, [item({ root: "t" }, STRING, stringBody("abc"))])])).toBeNull();
    const bytes = update(6, 0, [item({ parent: [5, 1] }, STRING, stringBody("x"))]);
    if (server.depths.admit([bytes]) === null) {
      // the engine takes it without failing, leaves nothing waiting and holds no live element for it
      expect(server.apply([bytes])).toBe(false);
      expect(parentOf(server.doc, [6, 0])).toBeNull();
    }
  });
});

// Random content of every kind Canvas and Docs use: maps, arrays, rich text, XML, Any values, non-BMP strings

const KEYS = ["k0", "k1", "k2", "k3", "k4"] as const;
const WORDS = ["a", "hello ", "日本語", "😀", "𝄞x", "ab😀cd", "\u{10FFFF}", "z"] as const;
const TAGS = ["p", "heading", "q"] as const;

type Any = null | boolean | number | string | undefined | Uint8Array | Any[] | { [key: string]: Any };
type In = Any | Branch;

function text(rng: Rng): string {
  let s = "";
  for (let n = rng.range(1, 4); n > 0; n--) s += rng.pick(WORDS);
  return s;
}

function any(rng: Rng, depth: number): Any {
  if (depth > 0 && rng.bool(0.3)) return anyContainer(rng, depth - 1);
  switch (rng.range(0, 7)) {
    case 0:
      return null;
    case 1:
      return rng.bool(0.5);
    case 2:
      return rng.random();
    case 3:
      return rng.range(-(2 ** 40), 2 ** 40);
    case 4: {
      const byte = rng.u8();
      return new Uint8Array(rng.range(0, 4)).fill(byte);
    }
    case 5:
      return undefined;
    default:
      return text(rng);
  }
}

function anyContainer(rng: Rng, below: number): Any {
  const n = rng.range(0, 3);
  if (rng.bool(0.5)) return Array.from({ length: n }, () => any(rng, below));
  const map: { [key: string]: Any } = {};
  for (let i = 0; i < n; i++) map[`f${i}`] = any(rng, below);
  return map;
}

/** A sequence element: Yjs takes `undefined` in maps and inside values, but not as an array element itself. */
function element0(v: Any): Any {
  return v === undefined ? null : v;
}

function attrs(rng: Rng): { [key: string]: Any } {
  const k = rng.range(0, 3);
  const value = k === 0 ? true : k === 1 ? null : text(rng);
  return { [rng.pick(["bold", "italic", "link"] as const)]: value };
}

/** A random shared type at most `room` levels high (sometimes exactly `room`, to reach the bound). */
function shared(rng: Rng, room: number): Branch {
  const height = rng.bool(0.08) ? room : rng.rangeIncl(1, Math.min(room, 3));
  return tree(rng, height);
}

function tree(rng: Rng, height: number): Branch {
  const below = height - 1;
  if (below === 0 && rng.bool(0.4)) return leaf(rng);
  switch (rng.range(0, 4)) {
    case 0:
      return arrayOf(kids(rng, below));
    case 1:
      return mapOf(rng, below) as Branch;
    case 2: {
      const f = new Y.XmlFragment();
      f.insert(0, xmlKids(rng, below));
      return f as unknown as Branch;
    }
    default:
      return element(rng, height) as unknown as Branch;
  }
}

/** `ArrayPrelim::from(values)`: a new array holding values and types. */
function arrayOf(values: In[]): Branch {
  const a = new Y.Array<In>();
  a.insert(0, values);
  return a as unknown as Branch;
}

function leaf(rng: Rng): Branch {
  return (rng.bool(0.5) ? new Y.Text(text(rng)) : new Y.XmlText(text(rng))) as unknown as Branch;
}

// Children of a new type: a few values, and (while `below` allows) one type `below` high, the path to the bound.
function kids(rng: Rng, below: number): In[] {
  const out: In[] = [];
  for (let n = rng.range(0, 3); n > 0; n--) out.push(element0(any(rng, 2)));
  if (below > 0) {
    const at = rng.rangeIncl(0, out.length);
    out.splice(at, 0, tree(rng, below));
  }
  return out;
}

// A new map holds one entry: the path towards the bound, or a value.
function mapOf(rng: Rng, below: number): Y.Map<In> {
  const value = below > 0 ? tree(rng, below) : any(rng, 2);
  return new Y.Map<In>([[rng.pick(KEYS), value]]);
}

function xmlKids(rng: Rng, room: number): (Y.XmlElement | Y.XmlText)[] {
  const out: (Y.XmlElement | Y.XmlText)[] = [];
  if (room > 0 && rng.bool(0.5)) out.push(new Y.XmlText(text(rng)));
  if (room > 0) out.splice(rng.rangeIncl(0, out.length), 0, element(rng, room));
  return out;
}

/** An XmlElement (with an attribute) at most `height` levels high. */
function element(rng: Rng, height: number): Y.XmlElement {
  const el = new Y.XmlElement(rng.pick(TAGS));
  el.insert(0, xmlKids(rng, height - 1));
  el.setAttribute(rng.pick(KEYS), text(rng));
  return el;
}

function span(rng: Rng, len: number): [number, number] {
  const i = rng.range(0, len);
  return [i, rng.rangeIncl(1, Math.min(len - i, 4))];
}

function editArray(rng: Rng, a: Y.Array<In>, room: number): void {
  const len = a.length;
  const at = rng.rangeIncl(0, len);
  const k = rng.range(0, 6);
  if ((k === 0 || k === 1) && room > 0) {
    a.insert(at, [shared(rng, room)]);
  } else if (k === 2 && len > 0) {
    const [i, n] = span(rng, len);
    a.delete(i, n);
  } else if (k === 4) {
    const values: In[] = [];
    for (let n = rng.range(1, 4); n > 0; n--) values.push(element0(any(rng, 2)));
    a.insert(at, values);
  } else {
    a.insert(at, [element0(any(rng, 3))]);
  }
}

function editMap(rng: Rng, m: Y.Map<In>, room: number): void {
  const key = rng.bool(0.5) ? rng.pick(KEYS) : `n${rng.range(0, 40)}`;
  const k = rng.range(0, 5);
  if ((k === 0 || k === 1) && room > 0) m.set(key, shared(rng, room));
  else if (k === 2) m.delete(key);
  else m.set(key, any(rng, 3));
}

// UTF-16 offsets between characters and embeds (never inside a surrogate pair).
function boundaries(t: Y.Text): number[] {
  const at = [0];
  for (const chunk of t.toDelta() as { insert: unknown }[]) {
    let last = at[at.length - 1] as number;
    if (typeof chunk.insert === "string") {
      for (const c of chunk.insert) {
        last += c.length;
        at.push(last);
      }
    } else {
      at.push(last + 1);
    }
  }
  return at;
}

function range(rng: Rng, at: number[]): [number, number] {
  const i = rng.range(0, at.length - 1);
  const j = rng.range(i + 1, Math.min(at.length, i + 6));
  return [at[i] as number, (at[j] as number) - (at[i] as number)];
}

/** Text and XmlText: plain and formatted inserts, formatting, embeds (values and shared types), deletes. */
function editText(rng: Rng, t: Y.Text, room: number): void {
  const at = boundaries(t);
  const i = at[rng.range(0, at.length)] as number;
  const k = rng.range(0, 8);
  if (k === 0) {
    t.insert(i, text(rng), attrs(rng));
  } else if ((k === 1 || k === 2) && at.length > 1) {
    const [from, len] = range(rng, at);
    t.format(from, len, attrs(rng));
  } else if (k === 3) {
    t.insertEmbed(i, anyContainer(rng, 1) as object);
  } else if (k === 4 && room > 0) {
    embedShared(rng, t, i, room);
  } else if (k === 5 && at.length > 1) {
    const [from, len] = range(rng, at);
    t.delete(from, len);
  } else {
    t.insert(i, text(rng));
  }
}

function embedShared(rng: Rng, t: Y.Text, i: number, room: number): void {
  switch (rng.range(0, 3)) {
    case 0:
      t.insertEmbed(i, arrayOf(kids(rng, room - 1)));
      break;
    case 1:
      t.insertEmbed(i, mapOf(rng, room - 1));
      break;
    default:
      t.insertEmbed(i, element(rng, room));
  }
}

function editXml(rng: Rng, x: Y.XmlFragment, room: number): void {
  const len = x.length;
  const at = rng.rangeIncl(0, len);
  const k = rng.range(0, 5);
  if ((k === 0 || k === 1) && room > 0) {
    const height = sharedHeight(rng, room);
    x.insert(at, [element(rng, height)]);
  } else if ((k === 2 || k === 3) && room > 0) {
    x.insert(at, [new Y.XmlText(text(rng))]);
  } else if (k === 4 && len > 0) {
    const [i, n] = span(rng, len);
    x.delete(i, n);
  }
}

function sharedHeight(rng: Rng, room: number): number {
  return rng.bool(0.08) ? room : rng.rangeIncl(1, Math.min(room, 3));
}

function editNode(rng: Rng, node: Out, room: number): void {
  if (node instanceof Y.Array) editArray(rng, node, room);
  else if (node instanceof Y.Map) editMap(rng, node, room);
  else if (node instanceof Y.XmlText) editXmlText(rng, node, room);
  else if (node instanceof Y.Text) editText(rng, node, room);
  else if (node instanceof Y.XmlElement) editElement(rng, node, room);
  else if (node instanceof Y.XmlFragment) editXml(rng, node, room);
}

function editXmlText(rng: Rng, t: Y.XmlText, room: number): void {
  if (rng.bool(0.2)) t.setAttribute(rng.pick(KEYS), text(rng));
  else editText(rng, t, room);
}

function editElement(rng: Rng, e: Y.XmlElement, room: number): void {
  if (rng.bool(0.2)) e.setAttribute(rng.pick(KEYS), text(rng));
  else editXml(rng, e, room);
}

/** Every live type of a document with its own depth (roots 0). */
function typesOf(doc: Y.Doc): [Out, number][] {
  const all: [Out, number][] = roots(doc).map((o) => [o, 0]);
  for (let next = 0; next < all.length; next++) {
    const [node, own] = all[next] as [Out, number];
    for (const c of children(node)) if (branchOf(c) !== null) all.push([c, own + 1]);
  }
  return all;
}

/** One edit in a random live type, often the deepest one (so documents reach the bound). */
function editOnce(doc: Y.Doc, rng: Rng): void {
  const all = typesOf(doc);
  let deepest = all[0] as [Out, number];
  for (const t of all) if (t[1] >= deepest[1]) deepest = t; // Rust's `max_by_key`: the last of the deepest
  const [node, own] = rng.bool(0.25) ? deepest : (all[rng.range(0, all.length)] as [Out, number]);
  editNode(rng, node, MAX_NESTING - own);
}

// Several clients exchanging updates in random orders; the server takes them as a room does

class Client {
  readonly doc: Y.Doc;
  readonly sink: Sink;
  outbox: Uint8Array[] = [];

  constructor(id: number) {
    this.doc = newDoc(id);
    roots(this.doc);
    this.sink = observed(this.doc);
  }

  edit(rng: Rng): void {
    this.doc.transact(() => {
      for (let n = rng.rangeIncl(1, 3); n > 0; n--) editOnce(this.doc, rng);
    });
    this.outbox.push(...drain(this.sink));
  }

  receive(bytes: Uint8Array): void {
    Y.applyUpdate(this.doc, bytes);
    drain(this.sink);
  }

  diff(sv: StateVector): Uint8Array {
    return Y.encodeStateAsUpdate(this.doc, Y.encodeStateVector(sv));
  }

  sv(): StateVector {
    return stateVector(this.doc);
  }
}

/** Counts over every case of a test. */
interface Tally {
  cases: number;
  steps: number;
  offers: number;
  accepted: number;
  missing: number;
  singles: number;
  merged: number;
  diffed: number;
  batches: number;
  resyncs: number;
  checks: number;
  rebuilds: number;
  seen: Seen;
  placed: Map<string, number>;
}

function tally(cases = 0): Tally {
  return {
    cases,
    steps: 0,
    offers: 0,
    accepted: 0,
    missing: 0,
    singles: 0,
    merged: 0,
    diffed: 0,
    batches: 0,
    resyncs: 0,
    checks: 0,
    rebuilds: 0,
    seen: seen(),
    placed: new Map(),
  };
}

/** A real update and the server it was offered to (index and snapshot as they were), for the mutation fuzz. */
interface Sample {
  depths: Depths;
  snapshot: Uint8Array;
  update: Uint8Array;
}

class World {
  readonly rng: Rng;
  readonly clients: Client[];
  readonly server = Server.new();
  readonly tally = tally(1);
  checkEvery = 1;
  sampleRate = 0;
  samples: Sample[] = [];

  constructor(
    readonly seed: bigint,
    clients: number,
  ) {
    this.rng = new Rng(seed);
    const ids = Array.from({ length: clients }, () => this.rng.range(2, 2 ** 53));
    this.clients = ids.map((id) => new Client(id));
  }

  context(): string {
    return `seed 0x${this.seed.toString(16)} after ${this.tally.steps} steps`;
  }

  step(): void {
    this.tally.steps += 1;
    const k = this.rng.range(0, 20);
    if (k <= 7) this.localEdit();
    else if (k <= 9) this.peerSync();
    else if (k === 10) this.peerRelay();
    else if (k <= 14) this.deliverOne();
    else if (k === 15) this.deliverMerged();
    else if (k === 16) this.deliverDiffed();
    else if (k === 17) this.deliverBatch();
    else this.resync();
  }

  client(): number {
    return this.rng.range(0, this.clients.length);
  }

  private c(i: number): Client {
    return this.clients[i] as Client;
  }

  localEdit(): void {
    const i = this.client();
    this.c(i).edit(this.rng);
  }

  sync(from: number, to: number): void {
    const u = this.c(from).diff(this.c(to).sv());
    this.c(to).receive(u);
  }

  peerSync(): void {
    const [from, to] = [this.client(), this.client()];
    if (from !== to) this.sync(from, to);
  }

  // One update of another client's in any order, held pending until what it needs arrives.
  // Never one that leaves a gap in a client's clocks (which yrs 0.28 clients mishandled; kept as in the original).
  peerRelay(): void {
    const [from, to] = [this.client(), this.client()];
    const u = this.queued(from);
    if (u === null) return;
    const lower = Y.parseUpdateMeta(u).from;
    const known = this.c(to).sv();
    if ([...lower].every(([client, clock]) => (known.get(client) ?? 0) >= clock)) this.c(to).receive(u);
  }

  queued(client: number): Uint8Array | null {
    const outbox = this.c(client).outbox;
    return outbox.length === 0 ? null : (outbox[this.rng.range(0, outbox.length)] as Uint8Array);
  }

  someQueued(n: number): Uint8Array[] {
    const clients = Array.from({ length: n }, () => this.client());
    return clients.map((c) => this.queued(c)).filter((u): u is Uint8Array => u !== null);
  }

  deliverOne(): void {
    const i = this.client();
    const sent = this.queued(i);
    if (sent === null) return;
    this.tally.singles += 1;
    if (this.offer([sent]) === null) {
      this.c(i).outbox = this.c(i).outbox.filter((u) => !sameBytes(u, sent));
    }
  }

  // Non-contiguous updates merged: the merge writes the gaps as Skip structs.
  deliverMerged(): void {
    const n = this.rng.rangeIncl(2, 4);
    const picked = this.someQueued(n);
    if (picked.length > 1) {
      this.tally.merged += 1;
      this.offer([Y.mergeUpdates(picked)]);
    }
  }

  deliverDiffed(): void {
    const i = this.client();
    const n = this.rng.rangeIncl(1, 4);
    const picked: Uint8Array[] = [];
    for (let k = 0; k < n; k++) {
      const u = this.queued(i);
      if (u !== null) picked.push(u);
    }
    if (this.rng.bool(0.5)) picked.push(this.c(i).diff(new Map()));
    if (picked.length === 0) return;
    const merged = Y.mergeUpdates(picked);
    this.tally.diffed += 1;
    this.offer([Y.diffUpdate(merged, Y.encodeStateVector(this.server.sv()))]);
  }

  // Updates applied together, as `apply_all` takes a batch.
  deliverBatch(): void {
    const n = this.rng.rangeIncl(2, 3);
    const picked = this.someQueued(n);
    if (picked.length > 0) {
      this.tally.batches += 1;
      this.offer(picked);
    }
  }

  resync(): void {
    const i = this.client();
    this.tally.resyncs += 1;
    const u = this.c(i).diff(this.server.sv());
    this.offer([u]);
  }

  offer(updates: Uint8Array[]): Refusal | null {
    this.sample(updates);
    this.tally.offers += 1;
    const result = this.server.offer(updates);
    if (result === null) {
      for (const u of updates) placements(u, this.tally.placed);
      this.accepted();
    } else if (result.kind === "Missing") {
      this.tally.missing += 1;
    } else {
      throw new Error(`${this.context()}: a client's update was refused: ${show(result)}: ${hexes(updates)}`);
    }
    return result;
  }

  accepted(): void {
    this.tally.accepted += 1;
    if (this.checkEvery > 0 && this.tally.accepted % this.checkEvery === 0) this.check();
  }

  sample(updates: Uint8Array[]): void {
    if (updates.length !== 1 || !this.rng.bool(this.sampleRate)) return;
    this.samples.push({
      depths: this.server.depths.clone(),
      snapshot: this.server.snapshot(),
      update: updates[0] as Uint8Array,
    });
  }

  check(): void {
    const s = assertExact(this.server.doc, this.server.depths, this.context());
    addSeen(this.tally.seen, s);
    this.tally.checks += 1;
  }

  rebuildCheck(): void {
    const rebuilt = this.server.rebuilt();
    if (!this.server.depths.agreesWith(rebuilt)) {
      throw new Error(`${this.context()}: the index differs from its rebuild`);
    }
    this.tally.rebuilds += 1;
  }

  /** Every client syncs with every other, then with the server: all accepted, all converged. */
  settle(): void {
    const n = this.clients.length;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) if (i !== j) this.sync(i, j);
    }
    for (let i = 0; i < n; i++) {
      if (pending(this.c(i).doc)) throw new Error(`client ${i} still waits`);
      const u = this.c(i).diff(this.server.sv());
      const r = this.offer([u]);
      if (r !== null) throw new Error(`${this.context()}: settling refused ${show(r)}`);
    }
    if (!this.clients.every((c) => sameSv(c.sv(), this.server.sv()))) {
      throw new Error(`${this.context()}: not converged`);
    }
    this.check();
    this.rebuildCheck();
  }
}

function addTally(total: Tally, t: Tally): void {
  for (const k of [
    "cases",
    "steps",
    "offers",
    "accepted",
    "missing",
    "singles",
    "merged",
    "diffed",
    "batches",
    "resyncs",
    "checks",
    "rebuilds",
  ] as const) {
    total[k] += t[k];
  }
  addSeen(total.seen, t.seen);
  for (const [k, n] of t.placed) total.placed.set(k, (total.placed.get(k) ?? 0) + n);
}

/** How each struct of an update is placed, read from the engine's own decoding of the update. */
function placements(bytes: Uint8Array, into: Map<string, number>): void {
  for (const s of Y.decodeUpdate(bytes).structs) {
    const key = placement(s);
    into.set(key, (into.get(key) ?? 0) + 1);
  }
}

function placement(s: Y.Item | Y.GC | Y.Skip): string {
  if (s instanceof Y.GC) return "GC struct";
  if (s instanceof Y.Skip) return "Skip struct";
  if (s.origin !== null) return "item placed by its origin";
  if (s.rightOrigin !== null) return "item placed by its right origin only";
  if (s.parent instanceof Y.ID) return "item under an explicit parent id";
  if (typeof s.parent === "string") return "item under a root name";
  return "unclassified";
}

function printTally(name: string, t: Tally): void {
  console.error(
    `${name}: ${t.cases} cases, ${t.steps} steps; server offers ${t.offers} (accepted ${t.accepted}, refused Missing ` +
      `${t.missing}; singles ${t.singles}, merged with skips ${t.merged}, diffed against state vectors ${t.diffed}, ` +
      `batches ${t.batches}, re-syncs ${t.resyncs}); ${t.checks} depth walks, ${t.rebuilds} rebuilds`,
  );
  const s = t.seen;
  console.error(
    `${name}: compared ${s.types} types, ${s.elements} sequence elements (relative positions), ${s.items} items by ` +
      `clock (${s.collected} collected skipped); deepest type ${s.deepest}`,
  );
  const placed = [...t.placed].toSorted(([a], [b]) => (a < b ? -1 : 1));
  console.error(`${name}: structs the server took: ${JSON.stringify(Object.fromEntries(placed))}`);
}

// (1) Differential: scanner depth == engine depth; (2) the index == the one rebuilt from a snapshot

function caseSeed(salt: number, kase: number): bigint {
  return (baseSeed() ^ BigInt(salt) ^ ((BigInt(kase) * 0x9e3779b97f4a7c15n) & MASK64)) & MASK64;
}

// (3) Mutation fuzz on real updates

/** Real updates from random cases, each with the server it met, plus crafted deep ones against an empty server. */
function corpus(cases: number): Sample[] {
  const samples: Sample[] = [];
  for (let kase = 0; kase < cases; kase++) {
    const w = new World(caseSeed(4, kase), 2 + (kase % 3));
    w.checkEvery = 0;
    w.sampleRate = 0.3;
    for (let s = 0; s < 80; s++) w.step();
    samples.push(...w.samples);
  }
  const depths = new Depths();
  const snapshot = Server.new().snapshot();
  const crafted = [
    elementChain(9, 64),
    elementChain(9, 2_000),
    update(9, 0, [item({ root: "a" }, ANY, nestedAny(400))]),
  ];
  for (const u of crafted) samples.push({ depths, snapshot, update: u });
  return samples;
}

const HUGE: number[][] = [
  [0xff, 0xff, 0xff, 0xff, 0x0f],
  [0x80, 0x80, 0x80, 0x80, 0x08],
  [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f],
  [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01],
];
const INTERESTING = [0, 1, 2, 0x7f, 0x80, 0xff, 4, 7, 8, 9, 10, 0x87, 117, 118];

function mutate(rng: Rng, bytes: Uint8Array, other: Uint8Array): Uint8Array {
  const b = Array.from(bytes);
  const times = rng.bool(0.6) ? 1 : rng.rangeIncl(2, 4);
  for (let t = 0; t < times; t++) mutateOnce(rng, b, other);
  return Uint8Array.from(b);
}

// Bit flips, truncation, inserted / deleted bytes, a splice of two updates, huge varints, trailing bytes.
function mutateOnce(rng: Rng, b: number[], other: Uint8Array): void {
  const at = rng.rangeIncl(0, b.length);
  const junk = Array.from({ length: rng.range(1, 8) }, () => rng.u8());
  switch (rng.range(0, 8)) {
    case 0:
      flip(rng, b);
      break;
    case 1:
      b.length = at;
      break;
    case 2:
      b.splice(at, 0, ...junk);
      break;
    case 3:
      b.splice(at, Math.min(at + junk.length, b.length) - at);
      break;
    case 4:
      b.length = at;
      b.push(...other.subarray(rng.rangeIncl(0, other.length)));
      break;
    case 5:
      b.splice(at, Math.min(at + 1, b.length) - at, ...(rng.pick(HUGE) as number[]));
      break;
    case 6:
      b.push(...junk);
      break;
    default:
      setByte(rng, b);
  }
}

function flip(rng: Rng, b: number[]): void {
  for (let n = rng.range(1, 4); n > 0; n--) {
    if (b.length > 0) {
      const i = rng.range(0, b.length);
      b[i] = (b[i] as number) ^ (1 << rng.range(0, 8));
    }
  }
}

function setByte(rng: Rng, b: number[]): void {
  if (b.length > 0) {
    const i = rng.range(0, b.length);
    b[i] = rng.pick(INTERESTING);
  }
}

/** What the engine did with an update the scanner admitted. */
type Verdict =
  | { kind: "Applied"; over: string | null }
  | { kind: "Miscounts" }
  | { kind: "DecodeFailed"; why: string }
  | { kind: "Pending" }
  | { kind: "RecordRefused"; refusal: Refusal; produced: string }
  | { kind: "Shallower"; why: string }
  | { kind: "Panicked"; why: string };

function label(v: Verdict): string {
  switch (v.kind) {
    case "Applied":
      return v.over === null ? "applied, depths exact" : "applied, index deeper than the engine somewhere";
    case "Miscounts":
      return "PROBLEM the engine encodes its clocks wrong";
    case "DecodeFailed":
      return "PROBLEM the engine's decode failed";
    case "Pending":
      return "PROBLEM the engine left it pending";
    case "RecordRefused":
      return "PROBLEM produced update refused";
    case "Shallower":
      return "PROBLEM index shallower than the engine";
    case "Panicked":
      return "PROBLEM the engine or the walk threw";
  }
}

function detail(v: Verdict): string {
  switch (v.kind) {
    case "DecodeFailed":
    case "Shallower":
    case "Panicked":
      return v.why;
    case "Applied":
      return v.over ?? "";
    case "RecordRefused":
      return `${show(v.refusal)}, produced ${v.produced}`;
    default:
      return "";
  }
}

function verify(s: Sample, bytes: Uint8Array): Verdict {
  try {
    return applied(s, bytes);
  } catch (e) {
    return { kind: "Panicked", why: String(e) };
  }
}

// On a copy of the sample's server, as the room would: decode, apply, record what the engine produced, compare.
function applied(s: Sample, bytes: Uint8Array): Verdict {
  try {
    Y.decodeUpdate(bytes);
  } catch (e) {
    return { kind: "DecodeFailed", why: String(e) };
  }
  const server = Server.load(s.snapshot, s.depths.clone());
  if (server.apply([bytes])) return { kind: "Pending" };
  if (!encodesItsOwnClocks(server)) return { kind: "Miscounts" };
  const refused = server.recordProduced();
  if (refused !== null) return { kind: "RecordRefused", refusal: refused[0], produced: hex(refused[1]) };
  const [seenNow, first] = check(server.doc, server.depths);
  return seenNow.under === 0 ? { kind: "Applied", over: first } : { kind: "Shallower", why: first ?? "" };
}

function reason(r: Refusal): string {
  switch (r.kind) {
    case "TooDeep":
      return "TooDeep";
    case "Missing":
      return "Missing";
    default:
      return `${r.kind}(${r.what})`;
  }
}

class Fuzz {
  cases = 0;
  accepted = 0;
  refused = new Map<string, number>();
  verdicts = new Map<string, number>();
  problems: string[] = [];
  examples = new Map<string, string>();
  maxNsPerByte = 0;
  maxNsPerByte1k = 0;
  maxNs = 0;

  scan(depths: Depths, bytes: Uint8Array): Refusal | null {
    const p = Scanner.bounded(depths, bytes);
    this.time(p, bytes.length);
    return p.result;
  }

  time(p: Probe, len: number): void {
    const perByte = p.ns / Math.max(len, 1);
    this.maxNsPerByte = Math.max(this.maxNsPerByte, perByte);
    if (len >= 1024) this.maxNsPerByte1k = Math.max(this.maxNsPerByte1k, perByte);
    this.maxNs = Math.max(this.maxNs, p.ns);
  }

  case(s: Sample, bytes: Uint8Array): void {
    this.cases += 1;
    const r = this.scan(s.depths, bytes);
    if (r !== null) {
      const k = reason(r);
      this.refused.set(k, (this.refused.get(k) ?? 0) + 1);
    } else {
      this.admitted(s, bytes);
    }
  }

  admitted(s: Sample, bytes: Uint8Array): void {
    this.accepted += 1;
    const verdict = verify(s, bytes);
    const l = label(verdict);
    this.verdicts.set(l, (this.verdicts.get(l) ?? 0) + 1);
    if (!(verdict.kind === "Applied" && verdict.over === null) && !this.examples.has(l)) {
      this.examples.set(l, `${detail(verdict)} ${hex(bytes)}`);
    }
    if (l.startsWith("PROBLEM")) {
      this.problems.push(`${l}: ${detail(verdict)}\nupdate ${hex(bytes)}\nsnapshot ${hex(s.snapshot)}`);
    }
  }
}

describe("room depth: properties", () => {
  /**
   * (1) Random documents and delivery orders.
   * After every update the server takes, each live type, sampled sequence element and held clock has the index's depth.
   * Admitted updates never leave the engine waiting.
   */
  test(
    "differential scanner depth matches yrs",
    () => {
      const cases = 40 * soak();
      const total = tally();
      for (let kase = 0; kase < cases; kase++) {
        const w = new World(caseSeed(1, kase), 2 + (kase % 4));
        for (let n = w.rng.range(30, 90); n > 0; n--) w.step();
        w.settle();
        addTally(total, w.tally);
      }
      printTally("differential", total);
      // some cases reach the bound
      expect(total.seen.deepest).toBeGreaterThanOrEqual(MAX_NESTING - 8);
      expect({ merged: total.merged > 0, diffed: total.diffed > 0, batches: total.batches > 0, missing: total.missing > 0 })
        .toEqual({ merged: true, diffed: true, batches: true, missing: true });
      // every placement and struct kind occurs
      expect([...total.placed.keys()].toSorted()).toEqual(
        [
          "GC struct",
          "Skip struct",
          "item placed by its origin",
          "item placed by its right origin only",
          "item under a root name",
          "item under an explicit parent id",
        ].toSorted(),
      );
    },
    LONG,
  );

  /** (2) The index built update by update equals the one rebuilt from the snapshot, every 25 updates up to 300. */
  test(
    "index equals rebuilt from snapshot",
    () => {
      const cases = 24 * soak();
      const total = tally();
      for (let kase = 0; kase < cases; kase++) {
        const w = new World(caseSeed(2, kase), 2 + (kase % 3));
        w.checkEvery = 0;
        const target = w.rng.rangeIncl(1, 300);
        while (w.tally.accepted < target) {
          w.step();
          if (w.tally.offers % 25 === 0) w.rebuildCheck();
        }
        w.settle();
        addTally(total, w.tally);
      }
      printTally("rebuilt", total);
    },
    LONG,
  );

  /** One long run: 2,000 updates or more from five clients, then the index is rebuilt from the snapshot and compared. */
  test(
    "long run index equals rebuilt",
    () => {
      const target = 2_000 * soak();
      const w = new World(caseSeed(3, 0), 5);
      w.checkEvery = 500;
      while (w.tally.accepted < target) w.step();
      w.settle();
      printTally("long run", w.tally);
      console.error(
        `long run: ${w.server.depths.runs()} runs in the index, snapshot ${w.server.snapshot().length} bytes`,
      );
    },
    LONG,
  );

  /**
   * (3) Real updates, mutated: the scanner never throws, stays linear and never recurses.
   * Linear is the best of three, retried under load.
   * Whatever it admits, the engine decodes and applies in full, never deeper than the index says.
   */
  test(
    "mutation fuzz",
    () => {
      const cases = 3_000 * soak();
      const samples = corpus(10);
      const rng = new Rng(caseSeed(5, 0));
      const fuzz = new Fuzz();
      const deep = [
        update(9, 0, [item({ root: "a" }, ANY, nestedAny(1_000_000))]),
        elementChain(9, 100_000),
      ];
      for (const bytes of deep) fuzz.case(samples[samples.length - 1] as Sample, bytes);
      for (let k = 0; k < cases; k++) {
        const s = samples[rng.range(0, samples.length)] as Sample;
        const other = (samples[rng.range(0, samples.length)] as Sample).update;
        fuzz.case(s, mutate(rng, s.update, other));
      }
      console.error(`fuzz corpus: ${samples.length} real and crafted updates`);
      console.error(
        `fuzz: ${fuzz.cases} cases, ${fuzz.accepted} admitted, refused ${JSON.stringify(Object.fromEntries(fuzz.refused))}`,
      );
      console.error(`fuzz: admitted -> ${JSON.stringify(Object.fromEntries(fuzz.verdicts))}`);
      for (const [what, bytes] of fuzz.examples) console.error(`fuzz: first ${what}: ${bytes.slice(0, 400)}`);
      console.error(
        `fuzz: max ${fuzz.maxNsPerByte.toFixed(0)} ns/byte over all cases, ${fuzz.maxNsPerByte1k.toFixed(0)} ns/byte ` +
          `over cases of 1 KiB or more, slowest scan ${Math.round(fuzz.maxNs / 1000)} µs`,
      );
      expect({ problems: fuzz.problems.length, first: fuzz.problems[0] ?? null }).toEqual({ problems: 0, first: null });
    },
    LONG,
  );
});
