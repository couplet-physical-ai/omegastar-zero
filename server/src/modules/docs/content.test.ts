import { describe, expect, test } from "bun:test";

import { Hono } from "hono";

import { F64, OmzError, type OmzEnv, bodyLimit, json, onError } from "../../core/index.ts";
import { type BlockChange, type ChangeKind, Doc, OpError, SchemaError, toText } from "../../lib/docmodel/index.ts";

import { docWire } from "./blocking.ts";
import { runTask } from "./convert.ts";

import {
  Format,
  MAX_CONTENT_BYTES,
  MAX_DIFF_WORK,
  MAX_TABLE_CELLS,
  Wrote,
  invalidContent,
  opFailed,
  parse,
  parseOnto,
  readContentIn,
  readOpsIn,
  withinDiffBound,
} from "./content.ts";
import { MAX_BODY_BYTES } from "./limits.ts";

function statusCode(e: unknown): [number, string] {
  if (e instanceof OmzError && (e.kind === "domain" || e.kind === "bad_request")) {
    return [e.status(), e.code ?? ""];
  }
  return [500, "unexpected"];
}

function thrown(f: () => unknown): unknown {
  try {
    f();
  } catch (e) {
    return e;
  }
  throw new Error("expected an error");
}

function placed(kind: ChangeKind): BlockChange {
  return { change: kind, blockId: null, beforeIndex: null, afterIndex: null, before: null, after: null };
}

function schema(code: SchemaError["code"]): SchemaError {
  const e = new SchemaError(code, "/content/0", "bad");
  e.limit = 7;
  e.blockId = "t1";
  return e;
}

describe("content", () => {
  test("a write is 200 once stored and 202 before", () => {
    const stored = new Wrote(1, true);
    const pending = new Wrote(null, false);
    expect(stored.status()).toBe(200);
    expect(pending.status()).toBe(202);
    expect(MAX_CONTENT_BYTES).toBe(16 * 1024 * 1024);
    expect(JSON.stringify(stored)).toBe('{"content_rev":1,"stored":true}');
  });

  test("schema errors map to their codes", () => {
    const other = invalidContent(schema("unknown_node"));
    expect(statusCode(other)).toEqual([400, "docs_invalid_content"]);
    const table = invalidContent(schema("table_too_large"));
    expect(statusCode(table)).toEqual([422, "docs_table_too_large"]);
    expect(table.message).toContain("table t1 would hold more than 7 cells");
  });

  test("op errors map to their codes", () => {
    const invalid = new OpError({ code: "invalid_content", index: 0, error: schema("unknown_node") });
    expect(statusCode(opFailed(invalid))).toEqual([400, "docs_invalid_content"]);
    const locked = new OpError({ code: "block_not_editable", index: 1, blockId: "b", reason: "newer node" });
    expect(statusCode(opFailed(locked))).toEqual([409, "docs_block_not_editable"]);
    const big = new OpError({ code: "table_too_large", index: 2, blockId: "t", limit: MAX_TABLE_CELLS });
    const e = opFailed(big);
    expect(statusCode(e)).toEqual([422, "docs_table_too_large"]);
    expect(e.message).toContain("op 2: table t would hold");
    const missing = new OpError({ code: "not_allowed", index: 3, message: "no" });
    expect(statusCode(opFailed(missing))).toEqual([409, "docs_op_failed"]);
  });

  test("markdown and html must be strings", () => {
    const md = parse(Format.Markdown, "# Title\n\nbody words");
    expect(JSON.stringify(md)).toContain("body words");
    const html = parse(Format.Html, "<p>html words</p>");
    expect(JSON.stringify(html)).toContain("html words");
    const notText = thrown(() => parse(Format.Markdown, 3));
    expect(statusCode(notText)).toEqual([400, "docs_invalid_content"]);
    expect(thrown(() => parse(Format.Json, { type: "nope" }))).toBeDefined();
  });

  test("html past docmodel's element cap is invalid content, in the blocking pool too", async () => {
    // docmodel builds at most 1,000,000 elements of HTML: the root, 999,998 spans and the paragraph text pass.
    const over = `${"<span></span>".repeat(999_998)}x`;
    expect(statusCode(thrown(() => parse(Format.Html, over)))).toEqual([400, "docs_invalid_content"]);
    expect(statusCode(thrown(() => parseOnto(Format.Html, over, Doc.empty())))).toEqual([400, "docs_invalid_content"]);
    const pooled = await runTask("putTarget", true, { format: "html", content: over, current: docWire(Doc.empty()) }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(statusCode(pooled)).toEqual([400, "docs_invalid_content"]);
    const at = parse(Format.Html, `${"<span></span>".repeat(999_997)}x`);
    expect(at.blocks().map((b) => b.type)).toEqual(["paragraph"]);
    expect(toText(at)).toBe("x");
  }, 120_000);

  test("the diff bound counts placed blocks times old blocks", () => {
    const two = [placed("added"), placed("moved")];
    expect(() => withinDiffBound(two, MAX_DIFF_WORK / 2)).not.toThrow();
    const over = thrown(() => withinDiffBound(two, MAX_DIFF_WORK / 2 + 1));
    expect(statusCode(over)).toEqual([413, "docs_too_large"]);
    const kept = [placed("removed"), placed("changed"), placed("removed")];
    expect(() => withinDiffBound(kept, Number.MAX_SAFE_INTEGER)).not.toThrow();
  });
});

// `Json<ContentIn>` / `Json<OpsIn>` through core's body reading, as axum + serde answered.

function app(): Hono<OmzEnv> {
  const a = new Hono<OmzEnv>();
  a.onError(onError);
  a.post("/api/t/content", bodyLimit(MAX_BODY_BYTES), async (c) => json(c, await readContentIn(c)));
  a.post("/api/t/ops", bodyLimit(MAX_BODY_BYTES), async (c) => {
    const b = await readOpsIn(c);
    return json(c, { ops: b.ops, base_rev: b.base_rev });
  });
  return a;
}

// The status, and the answer's text when it is a success. A refusal's text is the body reader's own.
async function send(path: string, body: string): Promise<[number, string]> {
  const res = await app().request(`/api/t/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  const text = await res.text();
  return [res.status, res.status >= 400 ? REFUSED : text];
}

const REFUSED = "refused";

// The bodies the Rust server refused and its status for each, from a probe of the v0.2.5 crates (axum 0.8.9 `Json`,
// serde_json 1.0.157, docmodel's derived `BlockOp`). 422: the JSON does not fit the type. 400: it is not JSON.
const RUST: [path: string, body: string, status: number][] = [
  ["ops", '{"ops":[\n{"op":"nope"}]}', 422],
  ["ops", '{"ops":[{"op":"delete"}]}', 422],
  ["ops", '{"ops":[{"block_id":"abcdef"}]}', 422],
  ["ops", '{"ops":[{"op":"delete","block_id":7}]}', 422],
  ["ops", '{"ops":[{"op":"delete","block_id":"abcdef","x":1}]}', 422],
  ["ops", '{"ops":[],"x":1}', 422],
  ["ops", '{"ops":[],"ops":[]}', 422],
  ["ops", '{"ops":[{"op":"nope"}],"ops":[]}', 422],
  ["ops", '{"ops":{}}', 422],
  ["ops", '{"ops":[{"op":"append","zzz":1}]}', 422],
  ["ops", '{"ops":[{"op":"delete","op":"delete","block_id":"a"}]}', 422],
  ["ops", '{"ops":[{"block_id":5,"op":"delete"}]}', 422],
  ["ops", '{"ops":[{"op":"delete","block_id":"a","block_id":"b"}]}', 422],
  ["ops", '{"ops":[{"op":"set_attrs","block_id":"a","attrs":[]}]}', 422],
  ["ops", '{"ops":[{"op":"append","blocks":[1],"markdown":"x"},{"op":5}]}', 422],
  ["ops", '{"ops":[["delete","abcdef"],["nope"]]}', 422],
  ["ops", '{"ops":[{"op":"append"}],"base_rev":1,"base_rev":2}', 422],
  ["content", '{"content":1,"base_rev":1.0}', 422],
  ["content", '{"content":1,"content":2}', 422],
  ["content", '{"content":1,"base_rev":"x","base_rev":1}', 422],
  ["content", '{"content":1,"format":{"html":null,"html":null}}', 400],
  ["content", '{"content":1,"format":{"html":1}}', 422],
  ["content", '{"content":1,"format":null}', 400],
  ["content", '{"content":1,"format":{}}', 400],
  ["content", '["markdown","x",3]', 422],
  ["content", '["markdown","x",3,true,"v",1]', 400],
  // release notes: a body both malformed and mistyped answers 400 (not JSON) where Rust answered 422 (the type,
  // seen before the syntax error).
  ["content", '{"overwrite":1,"content": tru}', 400],
  ["content", '{"content":1,"base_rev":18446744073709551616}', 422],
  ["content", '{"content":1,"base_rev":-0}', 422],
];

describe("request bodies", () => {
  test("every refusal is the Rust server's status", async () => {
    for (const [path, body, status] of RUST) {
      expect([body, ...(await send(path, body))]).toEqual([body, status, REFUSED]);
    }
  });

  test("content in: defaults, options and required fields", async () => {
    expect(await send("content", '{"content":"x"}')).toEqual([
      200,
      '{"format":"json","content":"x","base_rev":null,"overwrite":false,"version_label":null}',
    ]);
    expect(await send("content", '{"content":"x","base_rev":null,"version_label":null,"format":"html"}')).toEqual([
      200,
      '{"format":"html","content":"x","base_rev":null,"overwrite":false,"version_label":null}',
    ]);
    expect(
      await send("content", '{"format":"markdown","content":"x","base_rev":3,"overwrite":true,"version_label":"v"}'),
    ).toEqual([200, '{"format":"markdown","content":"x","base_rev":3,"overwrite":true,"version_label":"v"}']);
    expect(await send("content", "{}")).toEqual([422, REFUSED]);
    expect(await send("content", '{"content":null}')).toEqual([
      200,
      '{"format":"json","content":null,"base_rev":null,"overwrite":false,"version_label":null}',
    ]);
    expect(await send("content", '{"content":1,"extra":1}')).toEqual([422, REFUSED]);
    expect(await send("content", '{"content":1,"overwrite":null}')).toEqual([422, REFUSED]);
    expect(await send("content", '{"content":1,"version_label":7}')).toEqual([422, REFUSED]);
    expect(await send("content", '"x"')).toEqual([422, REFUSED]);
    expect(await send("content", '{"content":1,"format":"md"}')).toEqual([422, REFUSED]);
    expect(await send("content", '{"content":1,"format":{"html":null}}')).toEqual([
      200,
      '{"format":"html","content":1,"base_rev":null,"overwrite":false,"version_label":null}',
    ]);
    expect(await send("content", '["markdown","x",3,true,"v"]')).toEqual([
      200,
      '{"format":"markdown","content":"x","base_rev":3,"overwrite":true,"version_label":"v"}',
    ]);
    expect(await send("content", '{"content":1,"base_rev":-4}')).toEqual([
      200,
      '{"format":"json","content":1,"base_rev":-4,"overwrite":false,"version_label":null}',
    ]);
  });

  test("content is serde's value: floats stay floats, keys sorted", async () => {
    const body = '{"content":{"type":"doc","attrs":{"width":50.0,"b":1,"a":[2.50,1e2]}}}';
    const [status, text] = await send("content", body);
    expect(status).toBe(200);
    expect(text).toContain('"content":{"attrs":{"a":[2.5,100.0],"b":1,"width":50.0},"type":"doc"}');
  });

  test("ops in: required ops, optional base_rev, each op as docmodel's BlockOp", async () => {
    expect(await send("ops", '{"ops":[]}')).toEqual([200, '{"ops":[],"base_rev":null}']);
    expect(await send("ops", '{"ops":[],"base_rev":null}')).toEqual([200, '{"ops":[],"base_rev":null}']);
    expect(await send("ops", '{"base_rev":1}')).toEqual([422, REFUSED]);
    const all =
      '{"ops":[{"op":"append","markdown":"m"},{"op":"insert_after","block_id":"abcdef","blocks":[{"type":"paragraph"}]},' +
      '{"op":"insert_before","block_id":"abcdef","blocks":null},{"op":"replace","block_id":"abcdef","markdown":null},' +
      '{"op":"delete","block_id":"abcdef"},{"op":"set_attrs","block_id":"abcdef","attrs":{"z":1.0,"a":null}},' +
      '{"op":"replace_text","block_id":"abcdef","find":"a","replace":"b"},["append"]],"base_rev":4}';
    const [status, text] = await send("ops", all);
    expect(status).toBe(200);
    expect(text).toBe(
      '{"ops":[{"op":"append","markdown":"m"},{"op":"insert_after","block_id":"abcdef","blocks":[{"type":"paragraph"}]},' +
        '{"op":"insert_before","block_id":"abcdef"},{"op":"replace","block_id":"abcdef"},' +
        '{"op":"delete","block_id":"abcdef"},{"op":"set_attrs","block_id":"abcdef","attrs":{"a":null,"z":1.0}},' +
        '{"op":"replace_text","block_id":"abcdef","find":"a","replace":"b"},{"op":"append"}],"base_rev":4}',
    );
  });

  test("base_rev is an i64, exact over its whole range", async () => {
    for (const rev of ["9223372036854775807", "-9223372036854775808", "9007199254740993", "-9007199254740993"]) {
      expect(await send("ops", `{"ops":[],"base_rev":${rev}}`)).toEqual([200, `{"ops":[],"base_rev":${rev}}`]);
      expect(await send("content", `{"content":1,"base_rev":${rev}}`)).toEqual([
        200,
        `{"format":"json","content":1,"base_rev":${rev},"overwrite":false,"version_label":null}`,
      ]);
    }
    const past = '{"ops":[],"base_rev":9223372036854775808}';
    expect(await send("ops", past)).toEqual([422, REFUSED]);
  });

  test("core reads the body first", async () => {
    const res = await app().request("/api/t/content", { method: "POST", body: '{"content":1}' });
    expect(res.status).toBe(415);
    expect(await send("content", '{"content":')).toEqual([400, REFUSED]);
  });
});

describe("serde number texts", () => {
  test("an F64 content value reaches the schema as a float", async () => {
    const [, text] = await send("content", '{"content":{"x":1.0,"y":1}}');
    const parsed = JSON.parse(text) as { content: Record<string, unknown> };
    expect(parsed.content).toEqual({ x: 1, y: 1 });
    expect(text).toContain('"x":1.0');
    expect(new F64(1).toString()).toBe("1.0");
  });
});
