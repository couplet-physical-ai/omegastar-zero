import { describe, expect, test } from "bun:test";

import { deserializeJson, f64, jsonText, OmzError, parseJson, queryFromUri, SerdeError } from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import { Doc, Node } from "../../lib/docmodel/index.ts";
import { Level } from "./caller.ts";
import { MAX_CONTENT_BYTES } from "./limits.ts";
import {
  checkedWidth,
  checkLengths,
  checkPatch,
  Format,
  lenient,
  NewPageSchema,
  neededFor,
  outlineOf,
  type PagePatch,
  PagePatchSchema,
  PageQuerySchema,
  parse,
  patchFields,
  prepare,
  render,
  section,
} from "./pages.ts";

function failedFields(run: () => void): string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof OmzError && error.kind === "invalid") return Object.keys(error.fields ?? {});
    throw new Error(`expected an invalid field, got ${String(error)}`, { cause: error });
  }
  throw new Error("expected an invalid field, got Ok");
}

function isErr(run: () => unknown): boolean {
  try {
    run();
    return false;
  } catch {
    return true;
  }
}

function doc(): Doc {
  return parse(Format.Json, {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 1, blockId: "blk-h1" }, content: [{ type: "text", text: "A" }] },
      { type: "paragraph", attrs: { blockId: "blk-p1" }, content: [{ type: "text", text: "a" }] },
      { type: "heading", attrs: { level: 2, blockId: "blk-h2" }, content: [{ type: "text", text: "B" }] },
      { type: "paragraph", attrs: { blockId: "blk-p2" }, content: [{ type: "text", text: "b" }] },
      { type: "heading", attrs: { level: 1, blockId: "blk-h3" }, content: [{ type: "text", text: "C" }] },
    ],
  });
}

function sized(n: number): Doc {
  return parse(Format.Json, {
    type: "doc",
    content: [{ type: "paragraph", attrs: { blockId: "blk-big" }, content: [{ type: "text", text: "a".repeat(n) }] }],
  });
}

/** `doc.to_json().to_string().len()`. */
function len(d: Doc): number {
  return Buffer.byteLength(jsonText(d.toJson()), "utf8");
}

function heading(level: unknown, id: string): Node {
  return Node.element("heading", { level: level as never, blockId: id }, [Node.text("H")]);
}

/** axum's `Json<T>` of `v` through core's serde layer: the value, or serde's text. */
/** The body read, or `err <kind>` when serde refuses it (`data` is 422, `syntax` is 400). */
function body(schema: typeof NewPageSchema | typeof PagePatchSchema, v: unknown): unknown {
  try {
    return deserializeJson(new TextEncoder().encode(JSON.stringify(v)), schema);
  } catch (e) {
    if (e instanceof SerdeError) return `err ${e.kind}`;
    throw e;
  }
}

function newPageOk(v: unknown): boolean {
  return typeof body(NewPageSchema, v) !== "string";
}

function patchOk(v: unknown): boolean {
  return typeof body(PagePatchSchema, v) !== "string";
}

/** The query read, or `err <kind>` when serde refuses it. */
const query = (uri: string): unknown => {
  try {
    return queryFromUri(uri, PageQuerySchema);
  } catch (e) {
    if (e instanceof SerdeError) return `err ${e.kind}`;
    throw e;
  }
};

describe("pages", () => {
  test("a heading section runs to the next heading as high", () => {
    const d = doc();
    expect(section(d, "blk-h1")?.blocks().length).toBe(4);
    expect(section(d, "blk-h2")?.blocks().length).toBe(2);
    expect(section(d, "blk-h3")?.blocks().length).toBe(1);
    expect(section(d, "blk-p1")?.blocks().length).toBe(1);
    expect(section(d, "nope")).toBeNull();
  });

  test("every format parses and renders", () => {
    const md = parse(Format.Markdown, "# Hi\n\nthere");
    expect(render("text", md)).toBe("Hi\nthere");
    expect((render("markdown", md) as string).startsWith("# Hi")).toBe(true);
    expect((render("html", md) as string).includes("<h1")).toBe(true);
    expect(render("json", md)).toEqual(md.toJson());
    expect(render("none", md)).toBeNull();
    const html = parse(Format.Html, "<p>x</p>");
    expect(render("text", html)).toBe("x");
    expect(isErr(() => parse(Format.Markdown, 1))).toBe(true);
    expect(isErr(() => parse(Format.Json, { type: "nope" }))).toBe(true);
    expect(lenient("garbage").blocks().length).toBe(1);
    const p = prepare(md);
    expect(p.text).toBe("Hi\nthere");
    expect(Array.isArray(p.outline) ? p.outline.length : null).toBe(1);
  });

  test("patches are checked and named", () => {
    const none: PagePatch = {};
    expect(isErr(() => checkPatch(none))).toBe(false);
    expect(isErr(() => checkPatch({ width: "huge" }))).toBe(true);
    expect(isErr(() => checkPatch({ width: "wide" }))).toBe(false);
    expect(isErr(() => checkPatch({ status: "gone" }))).toBe(true);
    expect(isErr(() => checkPatch({ status: "archived" }))).toBe(false);
    expect(isErr(() => checkPatch({ status: "current" }))).toBe(false);
    expect(isErr(() => checkLengths("t".repeat(500), "i".repeat(64)))).toBe(false);
    expect(failedFields(() => checkLengths("t".repeat(501), null))).toEqual(["title"]);
    expect(failedFields(() => checkLengths(null, "i".repeat(65)))).toEqual(["icon"]);
    expect(checkedWidth(null)).toBe("narrow");
    expect(checkedWidth("full")).toBe("full");
    const p: PagePatch = { title: "x", owner_id: "00000000-0000-0000-0000-000000000000" };
    expect(patchFields(p)).toEqual(["title", "owner_id"]);
    expect(neededFor(p)).toBe(Level.Admin);
    expect(neededFor({})).toBe(Level.Edit);
  });

  test("content of exactly the limit is stored and one byte more is refused", () => {
    const overhead = len(sized(1)) - 1;
    const at = sized(MAX_CONTENT_BYTES - overhead);
    expect(len(at)).toBe(MAX_CONTENT_BYTES);
    expect(isErr(() => prepare(at))).toBe(false);
    let code: string | undefined;
    try {
      prepare(sized(MAX_CONTENT_BYTES - overhead + 1));
    } catch (error) {
      code = error instanceof OmzError ? error.body().error.code : undefined;
    }
    expect(code).toBe("docs_content_too_large");
  });

  // TS-only checks of the serde_json number and key rules the Rust types give for free.

  test("a float attr keeps serde's text through parse, prepare and render", () => {
    const sent = parseJson(
      '{"type":"doc","content":[{"type":"columns","content":[' +
        '{"type":"column","attrs":{"width":50.0},"content":[{"type":"paragraph","content":[{"type":"text","text":"a"}]}]},' +
        '{"type":"column","attrs":{"width":50.0},"content":[{"type":"paragraph","content":[{"type":"text","text":"b"}]}]}' +
        "]}]}",
    );
    const d = parse(Format.Json, sent);
    const p = prepare(d);
    const text = jsonText(p.json);
    expect(text).toContain('"width":50.0');
    // The size check measures exactly this text (serde's `to_string`), not JavaScript's `50`.
    expect(len(d)).toBe(Buffer.byteLength(text, "utf8"));
    expect(jsonText(render("json", lenient(parseJson(text))))).toContain('"width":50.0');
  });

  test("a stored outline with a float level reads as empty, as serde's u8 refuses it", () => {
    const stored = '{"blockId":"blk-h1","id":"blk-h1","level":LEVEL,"text":"A"}';
    expect(outlineOf(parseJson(`[${stored.replace("LEVEL", "1.0")}]`))).toEqual([]);
    const read = outlineOf(parseJson(`[${stored.replace("LEVEL", "1")}]`));
    expect(JSON.stringify(read)).toBe('[{"level":1,"text":"A","id":"blk-h1","blockId":"blk-h1"}]');
    expect(outlineOf(parseJson('[{"level":1,"text":"A"}]'))).toEqual([{ level: 1, text: "A", id: null, blockId: null }]);
    expect(outlineOf(parseJson('[{"level":256,"text":"A"}]'))).toEqual([]);
    expect(outlineOf(null)).toEqual([]);
  });

  test("prepare stores the outline as a serde Value: keys sorted", () => {
    const p = prepare(doc());
    expect(Object.keys((p.outline as object[])[0] as object)).toEqual(["blockId", "id", "level", "text"]);
  });

  test("a float heading level is no level for a section (as_u64), so it counts as 1", () => {
    const para = Node.element("paragraph", { blockId: "blk-p1" }, [Node.text("p")]);
    const asFloat = new Doc(Node.element("doc", {}, [heading(f64(2), "blk-h1"), para, heading(2, "blk-h2")]));
    expect(section(asFloat, "blk-h1")?.blocks().length).toBe(3);
    const asInt = new Doc(Node.element("doc", {}, [heading(2, "blk-h1"), para.clone(), heading(2, "blk-h2")]));
    expect(section(asInt, "blk-h1")?.blocks().length).toBe(2);
  });

  test("request bodies follow the Rust structs: Option, default and deny_unknown_fields", () => {
    const ok = newPageOk;
    expect(ok({ space_key: "eng" })).toBe(true);
    expect(ok({})).toBe(false);
    expect(ok({ space_key: null })).toBe(false);
    expect(ok({ space_key: "eng", nope: 1 })).toBe(false);
    for (const field of ["id", "parent_id", "after_id", "before_id", "title", "icon", "width", "template_id", "content"]) {
      expect(ok({ space_key: "eng", [field]: null })).toBe(true);
    }
    expect(ok({ space_key: "eng", format: "markdown" })).toBe(true);
    expect(body(NewPageSchema, { space_key: "eng" })).toEqual({ space_key: "eng", format: "json" });
    // serde_json's `deserialize_enum` refuses anything but a string or a map as a syntax error.
    expect(body(NewPageSchema, { space_key: "eng", format: null })).toBe("err syntax");
    expect(ok({ space_key: "eng", format: "rtf" })).toBe(false);
    expect(body(NewPageSchema, {})).toBe("err data");
    // uuid's serde reads a string in JSON (human-readable): 16 bytes as an array are refused.
    const bytes = Array.from({ length: 16 }, (_, i) => i);
    expect(ok({ space_key: "eng", parent_id: bytes })).toBe(false);
    expect(
      (body(NewPageSchema, { space_key: "eng", id: "{0190A1B2-C3D4-7E5F-8A9B-0C1D2E3F4A5B}" }) as { id: string }).id,
    ).toBe("0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b");
    const patch = patchOk;
    expect(patch({})).toBe(true);
    expect(patch({ title: null, icon: null, width: null, verified: null, owner_id: null, status: null })).toBe(true);
    expect(patch({ verified: "yes" })).toBe(false);
    expect(patch({ content: {} })).toBe(false);
  });

  test("the page query reads format, visit and block as Option", () => {
    expect(query("/p")).toEqual({ format: null, visit: null, block: null });
    expect(query("/p?format=text&visit=false&block=blk-1")).toEqual({ format: "text", visit: false, block: "blk-1" });
    expect(query("/p?visit=no")).toBe("err data");
    expect(query("/p?block=a&block=b")).toBe("err data");
  });

  test("jsonb read back from PostgreSQL keeps stored floats: outline, content and the content size", async () => {
    const tmp = await TempDb.create();
    if (tmp === null) return;
    try {
      const db = await tmp.connect();
      try {
        const [row] = (await db.sql.unsafe(
          `SELECT '[{"blockId":null,"id":null,"level":1.0,"text":"A"}]'::jsonb AS float_outline, ` +
            `'[{"blockId":null,"id":null,"level":1,"text":"A"}]'::jsonb AS int_outline, ` +
            `'{"type":"doc","content":[{"type":"columns","content":[` +
            `{"type":"column","attrs":{"width":50.0},"content":[{"type":"paragraph"}]},` +
            `{"type":"column","attrs":{"width":50.0},"content":[{"type":"paragraph"}]}]}]}'::jsonb AS content_json`,
        )) as unknown as [{ float_outline: unknown; int_outline: unknown; content_json: unknown }];
        expect(outlineOf(row.float_outline)).toEqual([]);
        expect(outlineOf(row.int_outline)).toEqual([{ level: 1, text: "A", id: null, blockId: null }]);
        const stored = lenient(row.content_json);
        const text = jsonText(stored.toJson());
        expect(text).toContain('"width":50.0');
        expect(len(stored)).toBe(Buffer.byteLength(text, "utf8"));
        expect(jsonText(prepare(stored).json)).toBe(text);
      } finally {
        await db.close();
      }
    } finally {
      await tmp.drop();
    }
  });
});
