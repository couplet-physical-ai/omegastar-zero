// nollm-ignore-file: verbatim Folio port, core 1aa006b
// Byte-level interop between omz-docmodel (yrs) and the editor's real stack: yjs + @tiptap/y-tiptap 3.3.0
// over a ProseMirror schema built from schema.json exactly like the editor's app/src/modules/docs/schema/pm.ts.
//   node interop.mjs gen <dir>    write JS-produced updates + expected JSON (committed as fixtures)
//   node interop.mjs check <dir>  read Rust-produced updates with y-tiptap and compare to Rust's expected JSON
//   node interop.mjs accept <dir> the same over a large batch: only counts and the first failures are printed
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Schema, Node } from "prosemirror-model";
import * as Y from "yjs";
import {
  prosemirrorJSONToYXmlFragment,
  yXmlFragmentToProseMirrorRootNode,
  updateYFragment,
  initProseMirrorDoc,
  absolutePositionToRelativePosition,
  relativePositionToAbsolutePosition,
} from "@tiptap/y-tiptap";

const here = dirname(fileURLToPath(import.meta.url));
const schemaDir = process.env.DOCMODEL_SCHEMA_DIR ?? join(here, "../../../../../../contract/docs/schema");
const json = JSON.parse(readFileSync(join(schemaDir, "schema.json"), "utf8"));
const FRAGMENT = json.yjs.fragment;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

function inRange(a, n) {
  return (a.min === undefined || n >= a.min) && (a.max === undefined || n <= a.max);
}

function urlAllowed(value, schemes) {
  // oxlint-disable-next-line eslint/no-control-regex -- ports the Rust URL check, which rejects control characters
  if (/[\u0000-\u001f\u007f\s\\]/.test(value)) return false;
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(value);
  return !!m && schemes.includes(m[1].toLowerCase());
}

function checkString(a, v) {
  if (typeof v !== "string") return false;
  if (a.maxLength !== undefined && v.length > a.maxLength) return false;
  return !a.pattern || new RegExp(a.pattern).test(v);
}

const CHECKS = {
  string: checkString,
  integer: (a, v) => Number.isInteger(v) && inRange(a, v),
  number: (a, v) => typeof v === "number" && Number.isFinite(v) && inRange(a, v),
  boolean: (_a, v) => typeof v === "boolean",
  enum: (a, v) => typeof v === "string" && (a.values ?? []).includes(v),
  uuid: (_a, v) => typeof v === "string" && UUID_RE.test(v),
  date: (_a, v) => typeof v === "string" && DATE_RE.test(v),
  url: (a, v) => checkString(a, v) && urlAllowed(v, a.schemes ?? []),
  integerArray: (a, v) => Array.isArray(v) && v.every((x) => Number.isInteger(x) && inRange(a, x)),
};

function attrSpecs(attrs) {
  const out = {};
  for (const a of attrs) {
    out[a.name] = {
      default: a.default,
      validate: (v) => {
        if (v === null || v === undefined) {
          if (!a.nullable) throw new RangeError(`${a.name}: null`);
          return;
        }
        if (!CHECKS[a.type](a, v)) throw new RangeError(`${a.name}: invalid ${a.type}`);
      },
    };
  }
  return out;
}

function buildSchema() {
  const nodes = {};
  for (const n of json.nodes) {
    const spec = { attrs: attrSpecs(n.attrs) };
    for (const k of ["content", "group", "marks"]) if (n[k] !== undefined) spec[k] = n[k];
    for (const k of ["inline", "atom", "code"]) if (n[k]) spec[k] = true;
    nodes[n.name] = spec;
  }
  const marks = {};
  for (const m of json.marks) {
    const spec = { attrs: attrSpecs(m.attrs) };
    if (m.inclusive !== undefined) spec.inclusive = m.inclusive;
    if (m.excludes !== undefined) spec.excludes = m.excludes;
    marks[m.name] = spec;
  }
  return new Schema({ topNode: json.topNode, nodes, marks });
}

const schema = buildSchema();

function ydoc0(update) {
  const d = new Y.Doc();
  Y.applyUpdate(d, update);
  return d;
}

function toB64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

function fromB64(s) {
  return new Uint8Array(Buffer.from(s, "base64"));
}

// Inline comment anchors as the editor stores them: Y.relativePositionToJSON of the start and end of a text range.
const ANCHOR_TEXTS = ["underline", "Careful", "Value"];

function anchorsFor(ydoc) {
  const frag = ydoc.getXmlFragment(FRAGMENT);
  const { doc, mapping } = initProseMirrorDoc(frag, schema);
  const rel = (p) => Y.relativePositionToJSON(absolutePositionToRelativePosition(p, frag, mapping));
  return ANCHOR_TEXTS.map((text) => {
    let start = -1;
    doc.descendants((node, pos) => {
      if (start < 0 && node.isText && node.text.includes(text)) start = pos + node.text.indexOf(text);
      return start < 0;
    });
    return { text, start: rel(start), end: rel(start + text.length) };
  });
}

function resolveAnchor(ydoc, anchor) {
  const frag = ydoc.getXmlFragment(FRAGMENT);
  const { doc, mapping } = initProseMirrorDoc(frag, schema);
  const abs = (j) => relativePositionToAbsolutePosition(ydoc, frag, Y.createRelativePositionFromJSON(j), mapping);
  const [a, b] = [abs(anchor.start), abs(anchor.end)];
  return a === null || b === null ? null : doc.textBetween(a, b);
}

// The cases JS produces: the every-node fixture and an incremental edit of it made by y-tiptap's own diffing.
function genCases() {
  const fixture = JSON.parse(readFileSync(join(schemaDir, "fixtures/every-node.json"), "utf8"));
  const ydoc = new Y.Doc();
  ydoc.clientID = 4242;
  prosemirrorJSONToYXmlFragment(schema, fixture, ydoc.getXmlFragment(FRAGMENT));
  const base = Y.encodeStateAsUpdate(ydoc);
  const baseJson = yXmlFragmentToProseMirrorRootNode(ydoc.getXmlFragment(FRAGMENT), schema).toJSON();
  const edited = structuredClone(fixture);
  edited.content[1].content[0] = { type: "text", marks: [{ type: "bold" }], text: "bolder " };
  edited.content.splice(2, 0, {
    type: "paragraph",
    attrs: { blockId: "jsnewblock", textAlign: null, indent: 0 },
    content: [{ type: "text", text: "added by y-tiptap ✓ 😀" }],
  });
  const sv = Y.encodeStateVector(ydoc);
  const meta = { mapping: new Map(), isOMark: new Map() };
  updateYFragment(ydoc, ydoc.getXmlFragment(FRAGMENT), Node.fromJSON(schema, edited), meta);
  const edit = Y.encodeStateAsUpdate(ydoc, sv);
  const editJson = yXmlFragmentToProseMirrorRootNode(ydoc.getXmlFragment(FRAGMENT), schema).toJSON();
  return [
    { name: "every-node", updates: [base], expected: baseJson, anchors: anchorsFor(ydoc0(base)) },
    { name: "every-node-edited", updates: [base, edit], expected: editJson },
  ];
}

function gen(dir) {
  mkdirSync(dir, { recursive: true });
  for (const c of genCases()) {
    const out = { updates: c.updates.map(toB64), expected: c.expected, anchors: c.anchors ?? [] };
    writeFileSync(join(dir, `${c.name}.js.json`), JSON.stringify(out, null, 1) + "\n");
  }
  console.log(JSON.stringify({ ok: true, dir }));
}

function elementCount(type) {
  let n = 0;
  for (const child of type.toArray()) {
    if (child instanceof Y.XmlElement) n += 1 + elementCount(child);
  }
  return n;
}

function checkOne(path) {
  const c = JSON.parse(readFileSync(path, "utf8"));
  const ydoc = new Y.Doc();
  for (const u of c.updates) Y.applyUpdate(ydoc, fromB64(u));
  const frag = ydoc.getXmlFragment(FRAGMENT);
  const before = elementCount(frag);
  let node;
  try {
    node = yXmlFragmentToProseMirrorRootNode(frag, schema);
    node.check();
  } catch (e) {
    return { file: path, ok: false, error: String(e) };
  }
  const after = elementCount(frag);
  const got = JSON.parse(JSON.stringify(node.toJSON()));
  const same = c.expected === null || isDeepStrictEqual(got, c.expected);
  const anchors = (c.anchors ?? []).map((a) => ({ want: a.text, got: resolveAnchor(ydoc, a) }));
  const anchorsOk = anchors.every((a) => a.got === a.want);
  const ok = same && before === after && anchorsOk;
  const detail = { deleted: before - after, anchors, sameJson: same };
  return ok ? { file: path, ok, ...detail } : { file: path, ok, ...detail, got, expected: c.expected };
}

function check(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".rust.json"));
  const results = files.map((f) => checkOne(join(dir, f)));
  const failed = results.filter((r) => !r.ok);
  const summary = results.map(({ file, ok, deleted, anchors }) => ({ file: file.split("/").pop(), ok, deleted, anchors }));
  console.log(JSON.stringify({ ok: failed.length === 0 && files.length > 0, checked: files.length, results: summary, failed }, null, 1));
  process.exit(failed.length === 0 && files.length > 0 ? 0 : 1);
}

// y-tiptap must take every element of every update as is: nothing deleted, node.check() passes, same JSON.
function accept(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".rust.json"));
  const bad = [];
  for (const f of files) {
    const r = checkOne(join(dir, f));
    if (!r.ok) bad.push({ ...r, file: f });
  }
  const ok = bad.length === 0 && files.length > 0;
  const failed = bad.slice(0, 3);
  console.log(JSON.stringify({ ok, checked: files.length, bad: bad.map((b) => b.file), failed }, null, 1));
  process.exit(ok ? 0 : 1);
}

const [cmd, dir] = process.argv.slice(2);
if (cmd === "gen") gen(dir);
else if (cmd === "check") check(dir);
else if (cmd === "accept") accept(dir);
else {
  console.error("usage: node interop.mjs gen|check|accept <dir>");
  process.exit(2);
}
