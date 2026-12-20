// nollm-ignore-file: verbatim Folio port, core 1aa006b
// Writes server/src/lib/docmodel/tests/yjs_surrogate/case_*.json: what real Yjs (13.6.33) does when text is split inside a UTF-16
// surrogate pair, for tests/yrs_yjs_equal.test.ts. Deterministic (fixed seeds and clientIDs); usage in README.md.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const Y = require("yjs");
const { simpleDiff } = require("lib0/diff");
const pkgVersion = (name) => JSON.parse(fs.readFileSync(path.join(path.dirname(require.resolve(name)), "..", "package.json"), "utf8")).version;
const VERSIONS = { yjs: pkgVersion("yjs"), lib0: pkgVersion("lib0/diff") };
if (VERSIONS.yjs !== "13.6.33") throw new Error(`need yjs 13.6.33, NODE_PATH resolved ${VERSIONS.yjs}`);

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".");
const REMOTE = "remote";
const hex = (u8) => Buffer.from(u8).toString("hex");
const unhex = (s) => new Uint8Array(Buffer.from(s, "hex"));
const isHi = (c) => c >= 0xd800 && c <= 0xdbff;
const isLo = (c) => c >= 0xdc00 && c <= 0xdfff;
const utf16hex = (s) => Array.from({ length: s.length }, (_, i) => s.charCodeAt(i).toString(16).padStart(4, "0")).join("");
const esc = (s) => Array.from({ length: s.length }, (_, i) => s.charCodeAt(i)).map((c) => (c > 0x7e ? `\\u${c.toString(16).padStart(4, "0")}` : String.fromCharCode(c))).join("");
const range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// UTF-16 offsets that fall between the two halves of a surrogate pair.
function insidePairs(s) {
  const out = [];
  for (let i = 1; i < s.length; i++) if (isHi(s.charCodeAt(i - 1)) && isLo(s.charCodeAt(i))) out.push(i);
  return out;
}

// Clocks (client, clock) that point between the halves of an intact pair in a live string item.
function pairClocks(doc) {
  const out = [];
  doc.store.clients.forEach((structs, client) => {
    for (const s of structs) {
      if (!(s instanceof Y.Item) || !(s.content instanceof Y.ContentString)) continue;
      for (const i of insidePairs(s.content.str)) out.push([client, s.id.clock + i]);
    }
  });
  return out;
}

const wellFormedDelta = (delta) => delta.map((op) => (typeof op.insert === "string" ? { ...op, insert: op.insert.toWellFormed() } : op));

function textView(name, kind, raw, delta) {
  const view = { name, kind, text: raw.toWellFormed() };
  if (delta) view.delta = wellFormedDelta(delta);
  if (!raw.isWellFormed()) view.raw_utf16 = utf16hex(raw);
  return view;
}

function rootView(doc, { name, kind }) {
  if (kind === "text") {
    const t = doc.getText(name);
    return textView(name, kind, t.toString(), t.toDelta());
  }
  if (kind === "xml") return textView(name, kind, doc.getXmlFragment(name).toString());
  const json = JSON.stringify(doc.getMap(name).toJSON());
  if (!json.isWellFormed()) throw new Error(`map root ${name} holds a lone surrogate`);
  return { name, kind, json: JSON.parse(json) };
}

const without = (obj, key) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));

const withoutRaw = (views) => JSON.stringify(views.map((view) => without(view, "raw_utf16")));

class Net {
  constructor(ids, roots, { gc = true, every = 1 } = {}) {
    this.updates = [];
    this.gc = gc;
    this.roots = roots;
    this.every = every;
    this.snaps = [];
    this.marks = [];
    this.docs = new Map();
    this.inbox = null;
    for (const id of ids) this.add(id, gc);
  }

  add(id, gc) {
    const doc = new Y.Doc({ gc });
    doc.clientID = id;
    const rec = { id, doc, applied: [], checkpoints: [] };
    doc.on("update", (u, _origin, _doc, tr) => {
      if (tr.local) this.record(rec, u);
    });
    this.docs.set(id, rec);
  }

  record(rec, u) {
    const k = this.updates.length;
    this.updates.push({ from: rec.id, hex: hex(u) });
    rec.applied.push(k);
    if (this.inbox) for (const [to, box] of this.inbox) if (to !== rec.id) box.push(k);
  }

  doc(id) {
    return this.docs.get(id).doc;
  }

  // Only while nothing is pending: yrs 0.28 integrates an out-of-order struct whose origins exist (a Skip fills the
  // clock gap), Yjs holds it pending, so mid-sync reads legitimately differ (the end states do not).
  checkpoint(id) {
    const rec = this.docs.get(id);
    const n = rec.applied.length;
    const last = rec.checkpoints.at(-1)?.after ?? 0;
    if (n - last < this.every || rec.doc.store.pendingStructs || rec.doc.store.pendingDs) return;
    const roots = this.roots.map((r) => rootView(rec.doc, r)).map((view) => without(view, "delta"));
    rec.checkpoints.push({ after: n, roots, sv: hex(Y.encodeStateVector(rec.doc)) });
  }

  local(id, fn) {
    const before = this.updates.length;
    const doc = this.doc(id);
    doc.transact(() => fn(doc));
    this.checkpoint(id);
    return range(before, this.updates.length);
  }

  deliver(to, k) {
    const rec = this.docs.get(to);
    rec.applied.push(k);
    Y.applyUpdate(rec.doc, unhex(this.updates[k].hex), REMOTE);
    this.checkpoint(to);
  }

  deliverAll(to, ks) {
    for (const k of ks) this.deliver(to, k);
  }

  sync(from, to) {
    const u = Y.encodeStateAsUpdate(this.doc(from), Y.encodeStateVector(this.doc(to)));
    const k = this.updates.length;
    this.updates.push({ from, hex: hex(u), sync: true });
    this.deliver(to, k);
  }

  syncAll() {
    for (let round = 0; round < 10; round++) {
      const before = this.updates.filter((u) => !u.sync).length;
      for (const a of this.docs.keys()) for (const b of this.docs.keys()) if (a !== b) this.sync(a, b);
      if (this.updates.filter((u) => !u.sync).length === before) return;
    }
    throw new Error("format cleanups kept emitting updates for 10 sync rounds");
  }

  snap(label, id) {
    this.snaps.push({ label, sv: Y.encodeStateVector(this.doc(id)) });
  }

  markPairs(id) {
    this.marks.push(...pairClocks(this.doc(id)));
  }
}

const svOf = (doc) => Y.decodeStateVector(Y.encodeStateVector(doc));

function svWith(base, entries) {
  const sv = new Map(base);
  for (const [c, k] of entries) sv.set(c, k);
  return sv;
}

// The state vectors each doc's diffs are taken from: peers, snapshots, clocks inside/next to pairs, random clocks.
function svCases(net, rec, rng, limit) {
  const own = svOf(rec.doc);
  const pairs = [...pairClocks(rec.doc), ...net.marks].filter(([c, k]) => k < (own.get(c) ?? 0));
  const out = [];
  for (const other of net.docs.values()) if (other !== rec) out.push([`peer ${other.id}`, svOf(other.doc)]);
  for (const s of net.snaps) out.push([`snapshot ${s.label}`, Y.decodeStateVector(s.sv)]);
  const picks = pairs.length <= 4 ? pairs : range(0, 4).map(() => pairs[Math.floor(rng() * pairs.length)]);
  for (const [c, k] of picks) {
    out.push([`own, client ${c} inside a pair at ${k}`, svWith(own, [[c, k]])]);
    out.push([`only client ${c} inside a pair at ${k}`, new Map([[c, k]])]);
    out.push([`own, client ${c} at pair start ${k - 1}`, svWith(own, [[c, k - 1]])]);
    out.push([`own, client ${c} after the pair ${k + 1}`, svWith(own, [[c, k + 1]])]);
  }
  const byClient = new Map(pairs.map(([c, k]) => [c, k]));
  if (byClient.size > 1) out.push(["every client inside a pair", svWith(new Map(), byClient)]);
  out.push(["random clocks", new Map([...own].map(([c, k]) => [c, Math.floor(rng() * (k + 1))]))]);
  const seen = new Set();
  const uniq = out.map(([label, sv]) => ({ label, sv: Y.encodeStateVector(sv) })).filter(({ sv }) => !seen.has(hex(sv)) && seen.add(hex(sv)));
  const pairFirst = [...uniq.filter((s) => s.label.includes("inside")), ...uniq.filter((s) => !s.label.includes("inside"))];
  return pairFirst.slice(0, limit);
}

// A fresh JS doc fed the same updates in the same order must end byte-equal to the doc itself: fixtures never hold
// JS-local state (such as a split that no update mentions) that yrs, the server or any peer could not see.
function checkReplay(net, rec, state) {
  const d = new Y.Doc({ gc: net.gc });
  d.clientID = 0x1fffff;
  for (const k of rec.applied) Y.applyUpdate(d, unhex(net.updates[k].hex), REMOTE);
  const again = Y.encodeStateAsUpdate(d);
  if (hex(again) === hex(state)) return;
  const views = (doc) => withoutRaw(net.roots.map((r) => rootView(doc, r)));
  throw new Error(`doc ${rec.id}: a JS replay of its updates differs from it\n${views(rec.doc)}\n${views(d)}\n${hex(state)}\n${hex(again)}`);
}

function docFixture(net, rec, rng, limit) {
  const state = Y.encodeStateAsUpdate(rec.doc);
  checkReplay(net, rec, state);
  const roots = net.roots.map((r) => rootView(rec.doc, r));
  const wire = new Y.Doc();
  Y.applyUpdate(wire, state);
  const wireRoots = net.roots.map((r) => rootView(wire, r));
  if (withoutRaw(roots) !== withoutRaw(wireRoots)) throw new Error(`doc ${rec.id}: JS doc and its own state differ:\n${withoutRaw(roots)}\n${withoutRaw(wireRoots)}`);
  if (rec.doc.store.pendingStructs || rec.doc.store.pendingDs) throw new Error(`doc ${rec.id} ends with pending updates`);
  const diffs = svCases(net, rec, rng, limit).map(({ label, sv }) => {
    const update = hex(Y.encodeStateAsUpdate(rec.doc, sv));
    const diffUpdate = hex(Y.diffUpdate(state, sv));
    return { label, sv: hex(sv), update, ...(diffUpdate === update ? {} : { diff_update: diffUpdate }) };
  });
  return { client: rec.id, applied: rec.applied, roots, sv: hex(Y.encodeStateVector(rec.doc)), state: hex(state), checkpoints: rec.checkpoints, diffs };
}

function runs(updates, cap) {
  const out = [];
  let start = 0;
  for (let i = 1; i <= updates.length; i++) {
    if (i < updates.length && updates[i].from === updates[start].from) continue;
    if (i - start > 1 && out.length < cap) out.push(range(start, i).map((k) => `u:${k}`));
    start = i;
  }
  return out;
}

function mergeSpecs(fx, runCap, mergeDocs) {
  const all = fx.updates.map((_, k) => `u:${k}`);
  const specs = [{ label: "all updates in order", inputs: all }, { label: "all updates reversed", inputs: all.toReversed() }];
  for (const r of runs(fx.updates, runCap)) specs.push({ label: `one author's run ${r[0]}..${r.at(-1)}`, inputs: r });
  fx.docs.slice(0, mergeDocs).forEach((d, di) => {
    for (const k of range(0, Math.min(3, fx.updates.length))) {
      specs.push({ label: `doc ${d.client} state + early update ${k} (its items unsplit)`, inputs: [`state:${di}`, `u:${k}`] });
      specs.push({ label: `early update ${k} (its items unsplit) + doc ${d.client} state`, inputs: [`u:${k}`, `state:${di}`] });
    }
    const inside = d.diffs.map((x, j) => [x, j]).filter(([x]) => x.label.includes("inside")).slice(0, 3);
    for (const [x, j] of inside) {
      specs.push({ label: `doc ${d.client} state + diff from "${x.label}"`, inputs: [`state:${di}`, `diff:${di}:${j}`] });
      specs.push({ label: `doc ${d.client} diff from "${x.label}" + state`, inputs: [`diff:${di}:${j}`, `state:${di}`] });
    }
  });
  return specs;
}

function resolveInput(fx, spec) {
  const [kind, a, b] = spec.split(":");
  if (kind === "u") return unhex(fx.updates[+a].hex);
  if (kind === "state") return unhex(fx.docs[+a].state);
  return unhex(fx.docs[+a].diffs[+b].update);
}

// A merge result byte-equal to an input state is stored as that reference ("state:N"), which keeps fixtures small.
function mergedRef(fx, merged) {
  const i = fx.docs.findIndex((d) => d.state === merged);
  return i < 0 ? merged : `state:${i}`;
}

function fixture(name, about, net, { seed = 1, limits = [40], runCap = 1000, mergeDocs = Infinity, expect = [] } = {}) {
  const rng = mulberry32(seed);
  const fx = { name, about, generator: VERSIONS, roots: net.roots, updates: net.updates, docs: [] };
  [...net.docs.values()].forEach((rec, i) => fx.docs.push(docFixture(net, rec, rng, limits[Math.min(i, limits.length - 1)])));
  fx.merges = mergeSpecs(fx, runCap, mergeDocs).map((m) => ({ ...m, update: mergedRef(fx, hex(Y.mergeUpdates(m.inputs.map((s) => resolveInput(fx, s))))) }));
  for (const e of expect) checkExpect(fx, e);
  fx.expect = expect;
  return fx;
}

function checkExpect(fx, { root, contains }) {
  for (const d of fx.docs) {
    const view = d.roots.find((r) => r.name === root);
    if (!view.text.includes(contains)) throw new Error(`${fx.name}: doc ${d.client} root ${root} lacks ${esc(contains)}: ${esc(view.text)}`);
  }
}

const TEXT = [{ name: "t", kind: "text" }];

// docs-qa tools/docs-qa/surrogate/cases.mjs (branch docs/qa): row, what the user does, text before, text after.
const DOCSQA = [
  ["1", "select 😀, type 😁 (same high surrogate)", "a😀b", "a😁b"],
  ["1", "paste-replace 😀 with 😁", "x😀y", "x😁y"],
  ["1", "replace 😀 with 🤖 (other high surrogate)", "a😀b", "a🤖b"],
  ["1", "replace 𠮷 with 𠮶 (astral CJK)", "a𠮷b", "a𠮶b"],
  ["2", "backspace the second of 😁😀", "😁😀", "😁"],
  ["2", "backspace the first of 😁😀 (caret between)", "😁😀", "😀"],
  ["2", "forward-delete the first of 😀😀😁", "😀😀😁", "😀😁"],
  ["2", "backspace a ZWJ family after text", "a👨‍👩‍👧b", "ab"],
  ["2", "backspace the last member of a ZWJ family", "👨‍👩‍👧", "👨‍👩‍"],
  ["2", "backspace one flag of 🇺🇸🇬🇧", "🇺🇸🇬🇧", "🇬🇧"],
  ["2", "backspace the skin tone of 👍🏽", "👍🏽", "👍"],
  ["2", "backspace the first of 👍🏽👍🏿", "👍🏽👍🏿", "👍🏿"],
  ["2", "backspace the first of 𠮷𠮶", "𠮷𠮶", "𠮶"],
  ["3", "type x between 😀😀", "😀😀", "😀x😀"],
  ["3", "type 😁 between 😀😀", "😀😀", "😀😁😀"],
  ["3", "type 😀 between 😁😁", "😁😁", "😁😀😁"],
  ["3", "type x inside a ZWJ family (after 👨)", "👨‍👩‍👧", "👨x‍👩‍👧"],
  ["3", "type 👦 at the end of a ZWJ family", "👨‍👩‍👧", "👨‍👩‍👧👦"],
  ["4", "IME commits 日本 after 😀", "😀", "😀日本"],
  ["4", "IME commits に before 😀", "😀", "に😀"],
  ["4", "IME replaces a composed 😀 with 😁 (emoji picker re-pick)", "😀", "😁"],
];

// Canvas spliceText's diff (docs-qa clientdiff.mjs): common prefix/suffix by UTF-16 unit, so it can cut pairs.
function canvasDiff(e, t) {
  let n = 0;
  const r = Math.min(e.length, t.length);
  while (n < r && e[n] === t[n]) n++;
  let i = 0;
  while (i < r - n && e[e.length - 1 - i] === t[t.length - 1 - i]) i++;
  return { index: n, remove: e.length - n - i, insert: t.slice(n, t.length - i) };
}
const DIFFS = { canvas: canvasDiff, docs: simpleDiff };

function edit(net, id, kind, neu) {
  const t = net.doc(id).getText("t");
  const d = DIFFS[kind](t.toString(), neu);
  const ups = net.local(id, () => {
    if (d.remove) t.delete(d.index, d.remove);
    if (d.insert) t.insert(d.index, d.insert);
  });
  return { ups, note: `${kind} diff {index ${d.index}, remove ${d.remove}, insert "${esc(d.insert)}"} by client ${id}` };
}

// One fixture per docs-qa row: seed 1 writes the old text; 2/4 edit with the Canvas/Docs diff, 3/5 are their peers,
// 6 receives both edits (concurrent) and the seed gets them last.
function docsQaCase(i, [row, what, old, neu]) {
  const net = new Net([1, 2, 3, 4, 5, 6], TEXT);
  const [base] = net.local(1, (d) => d.getText("t").insert(0, old));
  const notes = [];
  const edits = {};
  for (const [ed, peer, kind] of [[2, 3, "canvas"], [4, 5, "docs"]]) {
    net.deliver(ed, base);
    net.snap(`${kind} editor before the edit`, ed);
    const { ups, note } = edit(net, ed, kind, neu);
    edits[kind] = ups;
    net.deliver(peer, base);
    net.deliverAll(peer, ups);
    const read = (id) => esc(net.doc(id).getText("t").toString());
    notes.push(`${note}: the editor reads "${read(ed)}", its peer ${peer} "${read(peer)}"`);
  }
  net.deliverAll(6, [base, ...edits.canvas, ...edits.docs]);
  net.deliverAll(1, [...edits.docs, ...edits.canvas]);
  const slug = what.replace(/[^a-z0-9]+/gi, "_").replace(/^_|_$/g, "").toLowerCase();
  const about = `docs-qa row ${row}: ${what} ("${esc(old)}" -> "${esc(neu)}"). ${notes.join(". ")}`;
  return fixture(`case_docsqa_${String(i + 1).padStart(2, "0")}_${slug}`, about, net, { seed: 100 + i });
}

const textOf = (net, id, root = "t") => net.doc(id).getText(root);
const nth = (s, sub, n) => {
  let at = -1;
  for (let i = 0; i <= n; i++) at = s.indexOf(sub, at + 1);
  return at;
};

// docs-qa rawsplit.mjs (b72fb4e3) rebuilt with raw Yjs ops on a Docs page (XmlFragment "default" > paragraph > text):
// 10 is the room, 11 the raw client A, 12 a live peer, 13 a fresh peer that syncs from the room at the end.
function rawSplitCase() {
  const net = new Net([10, 11, 12, 13], [{ name: "default", kind: "xml" }]);
  const [seed] = net.local(10, (d) => {
    const p = new Y.XmlElement("paragraph");
    p.insert(0, [new Y.XmlText("Page body")]);
    d.getXmlFragment("default").push([p]);
  });
  net.deliverAll(11, [seed]);
  net.deliverAll(12, [seed]);
  const t = () => net.doc(11).getXmlFragment("default").get(0).get(0);
  const send = (ups) => [10, 12].forEach((to) => net.deliverAll(to, ups));
  send(net.local(11, () => t().insert(t().length, " keep-me")));
  send(net.local(11, () => t().insert(t().length, " 𝄞x")));
  net.markPairs(11);
  const pos = t().toString().indexOf("𝄞");
  send(net.local(11, () => t().delete(pos, 1)));
  const after = t().toString().indexOf("x", pos);
  send(net.local(11, () => t().insert(after, "Z")));
  send(net.local(11, () => t().insert(t().length, " tail-typed")));
  net.sync(10, 13);
  const about = "docs-qa rawsplit.mjs: A types ' keep-me', inserts ' 𝄞x', deletes the high half (1 UTF-16 unit), types Z after the remaining half, then ' tail-typed'";
  return fixture("case_docsqa_rawsplit", about, net, { seed: 300, expect: [{ root: "default", contains: " keep-me \uFFFDZx tail-typed" }] });
}

function remoteSplitCase() {
  const net = new Net([1, 2, 3, 4], TEXT);
  const t = (id) => textOf(net, id);
  const u0 = net.local(1, () => t(1).insert(0, "😀"));
  const u1 = net.local(1, () => t(1).insert(2, "😀𝄞"));
  net.markPairs(1);
  net.deliverAll(2, [...u0, ...u1]);
  const u2 = net.local(2, () => t(2).insert(1, "X"));
  const u3 = net.local(2, () => t(2).insert(t(2).toString().indexOf("𝄞") + 1, "Y"));
  const u4 = net.local(2, () => t(2).insert(4, "😁"));
  net.deliverAll(1, [...u2, ...u3, ...u4]);
  net.deliverAll(3, [...u3, ...u2, ...u4, ...u1, ...u0]);
  net.sync(2, 4);
  net.syncAll();
  const about = "1 types 😀 then 😀𝄞 (one merged item); 2 inserts X inside the first pair, Y inside 𝄞, 😁 inside the second 😀; 1 splits by remote integrate, 3 gets everything out of order (pending), 4 syncs from 2";
  return fixture("case_remote_integrate_split", about, net, { seed: 201 });
}

function concurrentInsertCase() {
  const net = new Net([1, 2, 3], TEXT);
  const t = (id) => textOf(net, id);
  const [base] = net.local(1, () => t(1).insert(0, "x😀y🇺🇸z"));
  net.markPairs(1);
  net.deliverAll(2, [base]);
  net.deliverAll(3, [base]);
  const a = net.local(1, () => t(1).insert(2, "1"));
  const b = net.local(2, () => t(2).insert(2, "2"));
  const b2 = net.local(2, () => t(2).delete(3, 1));
  const c = net.local(3, () => {
    t(3).insert(2, "33");
    t(3).insert(7, "4");
  });
  net.deliverAll(2, [...c, ...a]);
  net.deliverAll(1, [...b, ...b2, ...c]);
  net.deliverAll(3, [...b2, ...a, ...b]);
  net.syncAll();
  const about = "x😀y🇺🇸z: 1, 2 and 3 concurrently insert inside 😀 (2 also deletes the former low half), 3 inserts inside 🇺; delivered in different orders";
  return fixture("case_concurrent_insert_inside_pair", about, net, { seed: 202 });
}

function deleteRangesCase() {
  const net = new Net([1, 2, 3], TEXT);
  const t = (id) => textOf(net, id);
  const [base] = net.local(1, () => t(1).insert(0, "😀ab😁cd🇺🇸ef👩‍👩‍👧gh𝄞i"));
  net.markPairs(1);
  net.deliverAll(2, [base]);
  net.deliverAll(3, [base]);
  const b = net.local(2, () => t(2).delete(1, 4));
  const s3 = t(3).toString();
  const flag = s3.indexOf("🇺🇸");
  const c = net.local(3, () => t(3).delete(flag + 1, s3.indexOf("👩") + 1 - (flag + 1)));
  const a1 = net.local(1, () => t(1).delete(t(1).toString().indexOf("𝄞") + 1, 1));
  const a2 = net.local(1, () => t(1).delete(nth(t(1).toString(), "👩", 1), 1));
  net.deliverAll(1, [...b, ...c]);
  net.deliverAll(2, [...a2, ...a1, ...c]);
  net.deliverAll(3, [...a1, ...b, ...a2]);
  net.syncAll();
  const pairs3 = insidePairs(t(3).toString());
  const d = net.local(2, () => t(2).delete(0, Math.min(3, t(2).length)));
  const e = pairs3.length ? net.local(3, () => t(3).delete(pairs3[0], Math.min(2, t(3).length - pairs3[0]))) : [];
  net.deliverAll(1, [...e, ...d]);
  net.syncAll();
  const about = "😀ab😁cd🇺🇸ef👩‍👩‍👧gh𝄞i: deletes that start and end inside pairs (2: low 😀..high 😁, 3: low 🇺..high 👩), 1 deletes single halves; then overlapping deletes over the split halves";
  return fixture("case_delete_ranges_inside_pairs", about, net, { seed: 203 });
}

function formatEmbedCase() {
  const net = new Net([1, 2, 3], TEXT);
  const t = (id) => textOf(net, id);
  const [base] = net.local(1, () => t(1).insert(0, "a😀b😁c𝄞d"));
  net.markPairs(1);
  net.deliverAll(2, [base]);
  net.deliverAll(3, [base]);
  const a = [...net.local(1, () => t(1).format(1, 2, { bold: true })), ...net.local(1, () => t(1).format(2, 3, { italic: true }))];
  const b = [...net.local(2, () => t(2).insertEmbed(2, { img: "p" })), ...net.local(2, () => t(2).insert(6, "𝄞", { bold: true })), ...net.local(2, () => t(2).format(0, 4, { bold: null }))];
  const c = [...net.local(3, () => t(3).format(8, 1, { link: "u" })), ...net.local(3, () => t(3).insertEmbed(3, { img: "q" })), ...net.local(3, () => t(3).insert(t(3).length, "😀"))];
  net.deliverAll(1, [...c, ...b]);
  net.deliverAll(2, [...a, ...c]);
  net.deliverAll(3, [...b, ...a]);
  net.syncAll();
  const p1 = insidePairs(t(1).toString());
  if (p1.length) net.local(1, () => t(1).delete(p1[0], Math.min(3, t(1).length - p1[0])));
  const p2 = insidePairs(t(2).toString());
  if (p2.length) net.local(2, () => t(2).insert(p2.at(-1), "Ω", { italic: true }));
  net.syncAll();
  const about = "a😀b😁c𝄞d with formats on exactly a pair and from inside one pair to inside another, embeds inside and next to pairs, a bold 𝄞 inserted inside 😁, a link starting inside 𝄞; then deletes/inserts across format boundaries inside pairs";
  return fixture("case_format_embed_next_to_pairs", about, net, { seed: 204 });
}

function gcCase() {
  const net = new Net([1, 2, 3], [{ name: "t", kind: "text" }, { name: "m", kind: "map" }]);
  const t = (id) => textOf(net, id);
  const m = (id) => net.doc(id).getMap("m");
  const [base] = net.local(1, () => {
    t(1).insert(0, "😀a😀b😀c👩‍👩‍👧d");
    m(1).set("note", new Y.Text("m😀n𝄞o"));
    m(1).set("k", "v😀");
  });
  net.markPairs(1);
  net.deliverAll(2, [base]);
  net.deliverAll(3, [base]);
  const a = [...net.local(1, () => t(1).delete(2, 1)), ...net.local(1, () => t(1).delete(2, 2)), ...net.local(1, () => t(1).delete(3, 1))];
  const b = [...net.local(2, () => t(2).insert(3, "Y")), ...net.local(2, () => t(2).insert(5, "X")), ...net.local(2, () => m(2).delete("note"))];
  const c = net.local(3, () => m(3).get("note").insert(2, "Z"));
  net.deliverAll(1, [...b, ...c]);
  net.deliverAll(3, [...a, ...b]);
  net.deliverAll(2, [...c, ...a]);
  net.syncAll();
  const p = insidePairs(t(3).toString());
  if (p.length) net.local(3, () => t(3).insert(p[0], "W"));
  net.syncAll();
  const about = "gc on: 1 deletes 'a' between pairs, a whole 😀 and the high half of another; 2 concurrently inserts after the deleted 'a' and inside the deleted 😀, and deletes a map entry holding a Y.Text with pairs (GC structs) that 3 edits inside a pair";
  return fixture("case_gc_deleted_next_to_pairs", about, net, { seed: 205 });
}

const ATOMS = ["a", "b", "c", "x", "y", "z", " ", "é", "中", "日", "😀", "😁", "𝄞", "𠮷", "👩‍👩‍👧", "🇺🇸", "🇬🇧", "👍🏽", "\uFFFD", "\u200D"];
const ATTRS = [{ bold: true }, { bold: null }, { italic: true }, { italic: null }, { link: "u1" }, { link: "u2" }, { link: null }];
const pick = (rng, xs) => xs[Math.floor(rng() * xs.length)];
const randomString = (rng) => range(0, 1 + Math.floor(rng() * 4)).map(() => pick(rng, ATOMS)).join("");
const indexString = (t) => t.toDelta().map((op) => (typeof op.insert === "string" ? op.insert : "\u0001")).join("");

function pickOffset(rng, s, end) {
  const pairs = insidePairs(s);
  if (pairs.length && rng() < 0.4) return pick(rng, pairs);
  return Math.floor(rng() * (s.length + (end ? 1 : 0)));
}

function insertOp(t, rng, s, rich) {
  const off = pickOffset(rng, s, true);
  const r = rich ? rng() : 1;
  if (r < 0.1) t.insertEmbed(off, { img: `i${Math.floor(rng() * 1000)}` });
  else if (r < 0.2) t.insert(off, randomString(rng), pick(rng, ATTRS));
  else t.insert(off, randomString(rng));
}

function rangeOp(t, rng, s, max, fn) {
  const start = pickOffset(rng, s, false);
  fn(start, 1 + Math.floor(rng() * Math.min(max, s.length - start)));
}

function localOp(net, rng, id, roots, rich) {
  const root = roots.length > 1 && rng() < 0.2 ? roots[1].name : roots[0].name;
  const t = textOf(net, id, root);
  const s = indexString(t);
  const r = rng();
  net.local(id, () => {
    if (s.length === 0 || r < 0.5) insertOp(t, rng, s, rich);
    else if (!rich || r < 0.8) rangeOp(t, rng, s, 6, (i, n) => t.delete(i, n));
    else rangeOp(t, rng, s, 8, (i, n) => formatOutsidePairs(t, s, i, n, pick(rng, ATTRS)));
  });
}

// A format boundary inside a pair splits it in this doc only when no format item lands there (Yjs findPosition /
// formatText split first), so the random run widens formats to whole pairs; case_format_* formats inside pairs.
function formatOutsidePairs(t, s, i, n, attrs) {
  const inside = new Set(insidePairs(s));
  const start = inside.has(i) ? i - 1 : i;
  const end = inside.has(i + n) ? i + n + 1 : i + n;
  t.format(start, end - start, attrs);
}

// What an update needs: per client the first clock it writes, the ids its items point at, the ends of its deletes.
function needs(net, k) {
  net.needs ??= new Map();
  if (net.needs.has(k)) return net.needs.get(k);
  const { structs, ds } = Y.decodeUpdate(unhex(net.updates[k].hex));
  const ranges = new Map();
  const ids = [];
  for (const st of structs) {
    if (!ranges.has(st.id.client)) ranges.set(st.id.client, [st.id.clock, 0]);
    ranges.get(st.id.client)[1] = st.id.clock + st.length;
    if (st instanceof Y.Item) ids.push(...[st.origin, st.rightOrigin, st.parent].filter((id) => id && id.clock !== undefined));
  }
  ds.clients.forEach((list, client) => list.forEach((d) => ids.push({ client, clock: d.clock + d.len - 1 })));
  const need = { ranges, ids };
  net.needs.set(k, need);
  return need;
}

// Ready = applies without anything pending. The server refuses an update that needs what the room lacks (its sender
// re-syncs), and yrs 0.28 diverges from Yjs on out-of-order structs (README), so receivers take only ready ones.
function ready(net, sv, k) {
  const { ranges, ids } = needs(net, k);
  const inside = (id) => ranges.has(id.client) && ranges.get(id.client)[0] <= id.clock && id.clock < ranges.get(id.client)[1];
  const have = (id) => id.clock < (sv.get(id.client) ?? 0) || inside(id);
  return [...ranges].every(([client, [start]]) => start <= (sv.get(client) ?? 0)) && ids.every(have);
}

function deliverRandom(net, rng) {
  const options = [...net.inbox].flatMap(([to, box]) => {
    const sv = svOf(net.doc(to));
    return box.map((k, i) => [to, box, i, k]).filter(([, , , k]) => ready(net, sv, k));
  });
  if (!options.length) return false;
  const [to, box, i, k] = pick(rng, options);
  box.splice(i, 1);
  net.deliver(to, k);
  return true;
}

function divergence(net, ids, roots) {
  const parts = ids.map((id) => ({ id, sv: [...svOf(net.doc(id))].join(" "), views: roots.map((r) => rootView(net.doc(id), r)) }));
  const [a] = parts;
  return parts.slice(1).map((b) => {
    const at = a.views.map((v, i) => [v, b.views[i]]).filter(([x, y]) => JSON.stringify(x) !== JSON.stringify(y));
    return `${a.id} vs ${b.id}: sv ${a.sv} | ${b.sv}; text equal ${at.map(([x, y]) => x.text === y.text).join()}; ${at.map(([x, y]) => firstDiff(x.delta, y.delta)).join(" ")}`;
  }).join("\n");
}
const firstDiff = (x, y) => {
  const i = x.findIndex((op, j) => JSON.stringify(op) !== JSON.stringify(y[j]));
  return JSON.stringify([i, x.slice(Math.max(0, i - 1), i + 2), y.slice(Math.max(0, i - 1), i + 2)]);
};

// Random editing over 3+ clients: local ops are broadcast into per-client inboxes, delivered in random order (any
// ready one), plus occasional state-vector syncs; then drain, sync all, record.
function randomCase(name, { seed, ids, roots, ops, rich }) {
  const rng = mulberry32(seed);
  const net = new Net(ids, roots, { every: 60 });
  net.inbox = new Map(ids.map((id) => [id, []]));
  let done = 0;
  while (done < ops) {
    const r = rng();
    if (r < 0.6) {
      localOp(net, rng, pick(rng, ids), roots, rich);
      done++;
    } else if (r < 0.96) deliverRandom(net, rng);
    else {
      const [a, b] = [pick(rng, ids), pick(rng, ids)];
      if (a !== b) net.sync(a, b);
    }
  }
  while (deliverRandom(net, rng));
  net.inbox = null;
  net.syncAll();
  const views = ids.map((id) => JSON.stringify(roots.map((r) => rootView(net.doc(id), r))));
  if (new Set(views).size !== 1) throw new Error(`${name}: docs did not converge: ${divergence(net, ids, roots)}`);
  const about = `seed ${seed}: ${ops} local ops (${rich ? "insert/delete/format/embed over two Y.Text roots" : "insert/delete"}) over clients ${ids.join(", ")}, random delivery order; strings mix BMP, astral, ZWJ, flags, skin tones, U+FFFD, lone ZWJ; offsets are random UTF-16 units, 40% forced inside a pair; delivery takes a random ready update`;
  return fixture(name, about, net, { seed: seed + 1, limits: [6, 2], runCap: 30, mergeDocs: 1 });
}

const fixtures = DOCSQA.map((c, i) => docsQaCase(i, c));
fixtures.push(rawSplitCase(), remoteSplitCase(), concurrentInsertCase(), deleteRangesCase(), formatEmbedCase(), gcCase());
fixtures.push(randomCase("case_random_text", { seed: 0x5eed01, ids: [101, 202, 303], roots: TEXT, ops: 2400, rich: false }));
fixtures.push(randomCase("case_random_rich", { seed: 0x5eed02, ids: [111, 222, 333], roots: [...TEXT, { name: "u", kind: "text" }], ops: 2000, rich: true }));

fs.mkdirSync(OUT, { recursive: true });
for (const f of fs.readdirSync(OUT)) if (/^case_.*\.json$/.test(f)) fs.unlinkSync(path.join(OUT, f));
const compactNumbers = (json) => json.replace(/\[\n\s*(\d+(?:,\n\s*\d+)*)\n\s*\]/g, (_, inner) => `[${inner.replace(/\s+/g, "")}]`);
for (const fx of fixtures) fs.writeFileSync(path.join(OUT, `${fx.name}.json`), compactNumbers(JSON.stringify(fx, null, 1)) + "\n");
const counts = fixtures.map((fx) => `${fx.name}: ${fx.updates.length} updates, ${fx.docs.length} docs, ${fx.docs.reduce((n, d) => n + d.diffs.length, 0)} diffs, ${fx.merges.length} merges`);
console.log(`${fixtures.length} fixtures (yjs ${VERSIONS.yjs}, lib0 ${VERSIONS.lib0}) in ${OUT}\n${counts.join("\n")}`);
