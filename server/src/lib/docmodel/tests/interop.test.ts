// Byte-level interoperability with the editor stack (`yjs` and `@tiptap/y-tiptap` 3.3.0). JS → TS always runs.
// TS → JS runs when Node and npm-installed `node_modules` are available; otherwise it skips.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as Y from "yjs";
import { BlockOp, type Doc, FRAGMENT, applyOps, readY, validate, writeY } from "../index.ts";
import * as json from "../json.ts";
import type { Json, JsonObject } from "../json.ts";
import * as node from "./interop/node.ts";

function ops(v: Json[]): BlockOp[] {
  return v.map((o) => BlockOp.fromJson(o));
}

function get(o: Json | undefined, key: string): Json {
  return json.isObject(o) ? (json.get(o, key) ?? null) : null;
}

function caseOf(src: string): JsonObject {
  const v = json.parse(src);
  if (!json.isObject(v)) throw new Error("fixture: not an object");
  return v;
}

function fixture(name: string): string {
  return readFileSync(new URL(`./interop/fixtures/${name}.js.json`, import.meta.url), "utf8");
}

function load(c: JsonObject): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  for (const u of json.asArray(get(c, "updates")) ?? []) {
    const bytes = new Uint8Array(Buffer.from(json.asStr(u) ?? "", "base64"));
    Y.applyUpdate(y, bytes);
  }
  return [y, frag];
}

describe("tests", () => {

  const JS_FIXTURES: [string, string][] = [
    ["every-node", fixture("every-node")],
    ["every-node-edited", fixture("every-node-edited")],
  ];

  test("js_updates_read_exactly", () => {
    for (const [name, src] of JS_FIXTURES) {
      const c = caseOf(src);
      const [, frag] = load(c);
      const expected = validate(get(c, "expected"));
      // `${name}`: TS reads exactly what y-tiptap wrote
      const got = readY(frag);
      if (!got.eq(expected)) {
        expect([name, got.toJson()]).toEqual([name, expected.toJson()]);
      }
      expect(got.eq(expected)).toBe(true);
    }
  });

  /** The production path: a doc made by the editor binding, edited by `applyOps` and `writeY`. */
  function editedByRust(): [JsonObject, Doc] {
    const c = caseOf((JS_FIXTURES[0] as [string, string])[1]);
    const [y, frag] = load(c);
    const batch = ops([
      { op: "replace_text", block_id: "p1aaaaaaaa", find: "bold ", replace: "BOLDER bold " },
      {
        op: "insert_after",
        block_id: "h1aaaaaaaa",
        blocks: [{ type: "paragraph", content: [{ type: "text", text: "inserted by rust ✓ 😀" }] }],
      },
      { op: "set_attrs", block_id: "p1aaaaaaaa", attrs: { textAlign: "right" } },
      { op: "delete", block_id: "hr1aaaaaaa" },
      { op: "replace_text", block_id: "p6aaaaaaaa", find: "Name", replace: "Full name" },
    ]);
    applyOps(frag, batch);
    const j = readY(frag).toJson();
    const blocks = json.asArray(get(j, "content"));
    const panel = blocks?.find((b) => json.eq(get(b, "type"), "panel"));
    if (panel !== undefined) {
      const inner = json.asArray(get(json.asArray(get(panel, "content"))?.[0], "content"))?.[0];
      if (json.isObject(inner)) json.set(inner, "text", "Careful now");
    }
    const next = validate(j);
    y.transact(() => writeY(frag, next));
    const full = Y.encodeStateAsUpdate(y);
    const read = readY(frag);
    expect(read.eq(next)).toBe(true);
    const out: JsonObject = {
      updates: [Buffer.from(full).toString("base64")],
      expected: read.toJson(),
      anchors: json.clone(get(c, "anchors")),
    };
    return [out, read];
  }

  function writtenFromScratch(): JsonObject {
    const c = caseOf((JS_FIXTURES[0] as [string, string])[1]);
    const doc = validate(json.clone(get(c, "expected")));
    const y = new Y.Doc();
    const frag = y.getXmlFragment(FRAGMENT);
    y.transact(() => writeY(frag, doc));
    const full = Y.encodeStateAsUpdate(y);
    return { updates: [Buffer.from(full).toString("base64")], expected: doc.toJson() };
  }

  test(
    "rust_updates_read_by_y_tiptap",
    () => {
      const [edited, doc] = editedByRust();
      expect(doc.findBlock("hr1aaaaaaa")).toBeUndefined();
      const work = node.workdir();
      if (work === undefined) return;
      const dir = node.batchDir("interop");
      const write = (name: string, v: Json): void =>
        writeFileSync(path.join(dir, `${name}.rust.json`), json.stringify(v));
      write("edited-by-rust", edited);
      write("written-from-scratch", writtenFromScratch());
      const out = node.run(work, "check", dir, 120);
      const report = out.stdout.toString("utf8");
      if (out.status !== 0) {
        throw new Error(`y-tiptap refused TS's bytes:\n${report}\n${out.stderr.toString("utf8")}`);
      }
      let parsed: Json;
      try {
        parsed = json.parse(report);
      } catch (e) {
        throw new Error(`${String(e)}: ${report}`, { cause: e });
      }
      expect(json.eq(get(parsed, "checked"), 2)).toBe(true);
      console.error(report);
      if (existsSync(dir)) rmSync(dir, { recursive: true });
    },
    600_000,
  );
});
