// Each writer places text beyond the depth bound on the page or holds it unread in Yjs; no token is lost.
// A writer rejects typed content or stores what the reader reads or holds. Validation and the reader agree at depth 48.
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as Y from "yjs";
import * as json from "../json.ts";
import { trimEnd } from "../rs.ts";
import {
  BlockOp,
  DeError,
  type Doc,
  FRAGMENT,
  MAX_DEPTH,
  OpError,
  type PageRead,
  SchemaError,
  SchemaErrorCode,
  UnreadInline,
  WriteSource,
  applyOps,
  fromHtml,
  fromMarkdown,
  nodeFromJson,
  readFull,
  repairFull,
  validate,
  writeY,
  writeYChecked,
} from "../index.ts";
import type { Json, JsonObject } from "../index.ts";

const KINDS = ["blockquote", "panel", "bulletList", "taskList", "expand"] as const;

type Tok = [string, number];

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

/** One nesting step of `kind` around `inner`, with a token paragraph first; returns (node, levels added). */
function step(kind: string, n: number, tok: string, inner: Json | undefined): [JsonObject, number] {
  const p: JsonObject = {
    type: "paragraph",
    attrs: { blockId: `p${pad(n, 8)}x` },
    content: [{ type: "text", text: tok }],
  };
  const content: Json[] = inner === undefined ? [p] : [p, inner];
  const id = (k: string): string => `${k}${pad(n, 7)}x`;
  if (kind === "bulletList" || kind === "taskList") {
    const item = kind === "bulletList" ? "listItem" : "taskItem";
    const attrs: JsonObject = { blockId: id("i") };
    if (item === "taskItem") attrs.checked = false;
    const li: JsonObject = { type: item, attrs, content };
    return [{ type: kind, attrs: { blockId: id("l") }, content: [li] }, 2];
  }
  const attrs: JsonObject = { blockId: id("c") };
  if (kind === "panel") attrs.kind = "info";
  return [{ type: kind, attrs, content }, 1];
}

/** A page whose deepest token's text sits at `target` levels (doc = 1) or one past it, with a token at every level. */
function page(kinds: readonly number[], target: number): [JsonObject, Tok[]] {
  const plan: [string, number][] = [];
  let depth = 1;
  let i = 0;
  while (depth + 2 < target) {
    const kind = KINDS[kinds[i % kinds.length] as number] as string;
    const add = kind.endsWith("List") ? 2 : 1;
    plan.push([kind, depth + add]);
    depth += add;
    i += 1;
  }
  const toks: Tok[] = [];
  let inner: Json | undefined;
  for (let n = plan.length - 1; n >= 0; n--) {
    const [kind, at] = plan[n] as [string, number];
    const tok = `tok${pad(n, 3)}q`;
    toks.push([tok, at + 2]);
    inner = step(kind, n, tok, inner)[0];
  }
  const top: JsonObject = {
    type: "paragraph",
    attrs: { blockId: "toppara01x" },
    content: [{ type: "text", text: "top" }],
  };
  const content: Json[] = inner === undefined ? [top] : [top, inner];
  return [{ type: "doc", content }, toks];
}

function cases(dflt: number): number {
  const v = process.env.DOCMODEL_CASES;
  if (v !== undefined && /^\+?\d+$/.test(v)) {
    const n = Number(v);
    if (n <= 0xffff_ffff) return n;
  }
  return dflt;
}

/** A failed path (Rust's `Err(String)`). */
class PathError extends Error {}

function fail(msg: string): never {
  throw new PathError(msg);
}

function stateVector(y: Y.Doc): Uint8Array {
  return Y.encodeStateVector(y);
}

function typeOf(v: Json | undefined): string {
  return json.isObject(v) ? (json.asStr(json.get(v, "type")) ?? "paragraph") : "paragraph";
}

/** Writes JSON into Yjs as a peer would, at any depth (no validation). */
function rawYjs(doc: Json): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    const content = json.isObject(doc) ? json.asArray(json.get(doc, "content")) : undefined;
    for (const c of content ?? []) {
      const el = new Y.XmlElement(typeOf(c));
      f.push([el]);
      fill(el, c);
    }
  });
  return [y, f];
}

function fill(el: Y.XmlElement, v: Json): void {
  if (!json.isObject(v)) return;
  const attrs = json.asObject(json.get(v, "attrs"));
  for (const [k, a] of attrs === undefined ? [] : json.entries(attrs)) {
    const s = typeof a === "string" ? a : json.stringify(a);
    el.setAttribute(k, s);
  }
  for (const c of json.asArray(json.get(v, "content")) ?? []) {
    if (json.isObject(c) && json.get(c, "type") === "text") {
      el.push([new Y.XmlText(json.asStr(json.get(c, "text")) ?? "")]);
    } else {
      const kid = new Y.XmlElement(typeOf(c));
      el.push([kid]);
      fill(kid, c);
    }
  }
}

/** Text of every Yjs element whose block id the read reports unread (held whole). */
function heldText(f: Y.XmlFragment, read: PageRead): string {
  const ids = new Set(read.damage.unreadable.keys());
  const out: string[] = [];
  const stack: unknown[] = f.toArray();
  for (let c = stack.pop(); c !== undefined; c = stack.pop()) {
    if (c instanceof Y.XmlElement) {
      const raw: unknown = c.getAttribute("blockId");
      const id = raw === undefined ? undefined : typeof raw === "string" ? raw : JSON.stringify(raw);
      if (id !== undefined && ids.has(id)) {
        out.push(c.toString());
        out.push("\n");
      } else {
        stack.push(...c.toArray());
      }
    }
  }
  return out.join("");
}

function pageText(d: Doc): string {
  return d.root().plainText();
}

/** Every token is on the page or held unread; none in neither. */
function accounted(f: Y.XmlFragment, toks: readonly Tok[], what: string): PageRead {
  const read = readFull(f);
  const on = pageText(read.doc);
  const held = heldText(f, read);
  for (const [t, d] of toks) {
    if (!on.includes(t) && !held.includes(t)) {
      fail(`${what}: ${t} (text at depth ${d}) is neither on the page nor held: ${JSON.stringify(read.damage)}`);
    }
  }
  return read;
}

function allOnPage(d: Doc, toks: readonly Tok[], what: string): void {
  const on = pageText(d);
  const missing = toks.find(([t]) => !on.includes(t));
  if (missing !== undefined) fail(`${what}: ${missing[0]} (text at depth ${missing[1]}) lost`);
}

/** A validated document written into a fresh page reads back exactly, with nothing held. */
function storesWhole(doc: Doc, what: string): void {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  writeY(f, doc);
  const back = readFull(f);
  if (back.damage.unreadable.size > 0 || back.damage.lossy.size > 0) {
    fail(`${what}: an accepted document reads back with unread content: ${JSON.stringify(back.damage)}`);
  }
  if (!json.eq(back.doc.toJson(), doc.toJson())) fail(`${what}: the read differs from the write`);
}

function rawPath(doc: JsonObject, toks: readonly Tok[]): void {
  const [, f] = rawYjs(doc);
  const read = accounted(f, toks, "raw Yjs read");
  const edited: JsonObject = read.doc.toJson();
  ((edited.content as Json[])[0] as JsonObject).content = [{ type: "text", text: "top edited" }];
  let editedDoc: Doc;
  try {
    editedDoc = validate(edited);
  } catch (e) {
    if (e instanceof SchemaError) fail(`read revalidates: ${e.toString()}`);
    throw e;
  }
  const writes: [Doc, string][] = [
    [read.doc, "saving the read"],
    [editedDoc, "an edit elsewhere"],
  ];
  for (const [d, what] of writes) {
    try {
      writeYChecked(f, d, WriteSource.Json);
    } catch (e) {
      if (e instanceof UnreadInline) fail(`${what}: ${e.toString()}`);
      throw e;
    }
    accounted(f, toks, what);
  }
  storesWhole(read.doc, "a copy of the read (copy, template, restore)");
}

function jsonPath(doc: JsonObject, toks: readonly Tok[], deepest: number): void {
  let valid: Doc;
  try {
    valid = validate(json.clone(doc));
  } catch (e) {
    if (!(e instanceof SchemaError)) throw e;
    if (e.code === SchemaErrorCode.TooDeep && deepest > MAX_DEPTH) return;
    fail(`validate refused text at depth ${deepest}: ${e.toString()}`);
  }
  allOnPage(valid, toks, "validate");
  storesWhole(valid, "PUT content");
}

function lenientPath(doc: JsonObject, toks: readonly Tok[]): void {
  let root;
  try {
    root = nodeFromJson(json.clone(doc));
  } catch (e) {
    if (e instanceof DeError) fail(e.message);
    throw e;
  }
  const read = repairFull(root);
  if (read.damage.cut !== undefined) return;
  allOnPage(read.doc, toks, "repair_full without a cut");
  storesWhole(read.doc, "repair_full");
}

/** Markdown of the same nesting where markdown has it (blockquotes, lists); other kinds as blockquotes. */
function markdown(kinds: readonly number[], toks: readonly Tok[]): string {
  const out: string[] = ["top\n\n"];
  let prefix = "";
  const rev = toks.toReversed();
  rev.forEach(([t], i) => {
    switch (KINDS[kinds[i % kinds.length] as number]) {
      case "bulletList":
        prefix += "- ";
        break;
      case "taskList":
        prefix += "- [ ] ";
        break;
      default:
        prefix += "> ";
    }
    out.push(`${prefix}${t}\n`);
    prefix = Array.from(prefix, (c) => (c === ">" ? ">" : " ")).join("");
    out.push(`${trimEnd(prefix)}\n`);
  });
  return out.join("");
}

function html(kinds: readonly number[], toks: readonly Tok[]): string {
  let open = "<p>top</p>";
  let close = "";
  const rev = toks.toReversed();
  rev.forEach(([t], i) => {
    let o: string;
    let c: string;
    switch (KINDS[kinds[i % kinds.length] as number]) {
      case "bulletList":
        [o, c] = ["<ul><li>", "</li></ul>"];
        break;
      case "taskList":
        [o, c] = ["<ol><li>", "</li></ol>"];
        break;
      default:
        [o, c] = ["<blockquote>", "</blockquote>"];
    }
    open += `${o}<p>${t}</p>`;
    close = `${c}${close}`;
  });
  return `${open}${close}`;
}

function imported(doc: Doc, toks: readonly Tok[], what: string): void {
  allOnPage(doc, toks, what);
  storesWhole(doc, what);
}

function opsPath(doc: JsonObject, toks: readonly Tok[]): void {
  let valid: Doc;
  try {
    valid = validate(json.clone(doc));
  } catch (e) {
    if (e instanceof SchemaError) return;
    throw e;
  }
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  writeY(f, valid);
  // `max_by_key`: the last of the deepest.
  let deepest = "";
  let best = -1;
  for (const [t, d] of toks) {
    if (d >= best) {
      best = d;
      deepest = t;
    }
  }
  const digits = deepest.slice(3, 6);
  const n = /^\+?\d+$/.test(digits) ? Number(digits) : 0;
  const id = `p${pad(n, 8)}x`;
  const md = "- ins1q\n  - ins2q\n    > ins3q\n";
  let ops: BlockOp[];
  try {
    ops = [BlockOp.fromJson({ op: "insert_after", block_id: id, markdown: md })];
  } catch (e) {
    if (e instanceof DeError) fail(e.message);
    throw e;
  }
  const before = stateVector(y);
  try {
    applyOps(f, ops);
  } catch (e) {
    if (!(e instanceof OpError)) throw e;
    const v = e.variant;
    if (v.code === "invalid_content" && v.error.code === SchemaErrorCode.TooDeep) {
      if (!json.eq(Array.from(stateVector(y)), Array.from(before))) fail("a refused op wrote");
      return;
    }
    fail(`apply_ops: ${e.toString()}`);
  }
  const read = readFull(f);
  const all: Tok[] = [...toks, ["ins1q", 0], ["ins2q", 0], ["ins3q", 0]];
  allOnPage(read.doc, all, "apply_ops insert");
  if (read.damage.unreadable.size > 0) fail(`ops stored unread: ${JSON.stringify(read.damage)}`);
}

function everyPath(kinds: readonly number[], target: number): void {
  const [doc, toks] = page(kinds, target);
  const deepest = toks.reduce((m, [, d]) => Math.max(m, d), 0);
  rawPath(doc, toks);
  jsonPath(doc, toks, deepest);
  lenientPath(doc, toks);
  opsPath(doc, toks);
  imported(fromMarkdown(markdown(kinds, toks)), toks, "markdown import");
  imported(fromHtml(html(kinds, toks)), toks, "HTML import");
}

describe("tests", () => {
  test("text_past_the_depth_bound_is_never_lost", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: KINDS.length - 1 }), { minLength: 1, maxLength: 5 }),
        fc.integer({ min: 45, max: 53 }),
        (kinds, target) => {
          try {
            everyPath(kinds, target);
          } catch (e) {
            if (e instanceof PathError) {
              throw new Error(`kinds ${JSON.stringify(kinds)} target ${target}: ${e.message}`, { cause: e });
            }
            throw e;
          }
        },
      ),
      { numRuns: cases(64) },
    );
  }, 60_000);

  test("every_kind_alone_at_every_depth", () => {
    KINDS.forEach((kind, k) => {
      for (let target = 45; target < 54; target++) {
        try {
          everyPath([k], target);
        } catch (e) {
          if (e instanceof PathError) throw new Error(`${kind} at ${target}: ${e.message}`, { cause: e });
          throw e;
        }
      }
    });
  });

  /**
   * The deepest node accepted by `validate` is also the deepest the reader reads.
   * An empty block at `MAX_DEPTH` is accepted and read back as itself, not held. A block with text there is refused.
   */
  test("validate_and_the_reader_agree_at_the_last_level", () => {
    const leaves: JsonObject[] = [
      { type: "paragraph", attrs: { blockId: "leafpara1x" } },
      { type: "heading", attrs: { blockId: "leafhead1x", level: 2 } },
      { type: "horizontalRule", attrs: { blockId: "leafrule1x" } },
      { type: "codeBlock", attrs: { blockId: "leafcode1x" } },
    ];
    for (const leaf of leaves) {
      let node: Json = json.clone(leaf);
      for (let n = MAX_DEPTH - 2 - 1; n >= 0; n--) {
        node = { type: "blockquote", attrs: { blockId: `q${pad(n, 8)}x` }, content: [node] };
      }
      let doc: Doc;
      try {
        doc = validate({ type: "doc", content: [node] });
      } catch (e) {
        const shown = JSON.stringify(leaf.type);
        throw new Error(`${shown}: an empty block at ${MAX_DEPTH} is valid: ${String(e)}`, { cause: e });
      }
      try {
        storesWhole(doc, json.asStr(leaf.type) ?? "");
      } catch (e) {
        if (e instanceof PathError) throw new Error(e.message, { cause: e });
        throw e;
      }
    }
    let node: Json = { type: "paragraph", content: [{ type: "text", text: "deep" }] };
    for (let i = 0; i < MAX_DEPTH - 2; i++) {
      node = { type: "blockquote", content: [node] };
    }
    let refused: unknown;
    try {
      validate({ type: "doc", content: [node] });
    } catch (e) {
      refused = e;
    }
    expect(
      refused instanceof SchemaError && refused.code === SchemaErrorCode.TooDeep,
      refused === undefined ? "Ok(())" : String(refused),
    ).toBe(true);
  });

  /** A raw Yjs peer writes an empty paragraph at `MAX_DEPTH`: it reads as itself, and saving the read is a no-op. */
  test("a_peers_empty_block_at_the_last_level_reads_and_stays", () => {
    let node: Json = { type: "paragraph", attrs: { blockId: "leafpara1x" } };
    for (let n = MAX_DEPTH - 2 - 1; n >= 0; n--) {
      node = { type: "blockquote", attrs: { blockId: `q${pad(n, 8)}x` }, content: [node] };
    }
    const [y, f] = rawYjs({ type: "doc", content: [node] });
    const read = readFull(f);
    expect(read.damage.unreadable.size, JSON.stringify(read.damage)).toBe(0);
    expect(read.doc.findBlock("leafpara1x")).toBeDefined();
    const sv = stateVector(y);
    writeYChecked(f, read.doc, WriteSource.Json);
    expect(stateVector(y)).toEqual(sv);
  });
});
