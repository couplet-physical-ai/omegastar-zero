import { describe, expect, test } from "bun:test";
import * as json from "./json.ts";
import type { Json, JsonObject } from "./json.ts";
import { AttrType, SCHEMA_JSON, Schema, compilePattern, schema, schemaError } from "./schema.ts";

function must<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(what);
  return v;
}

const attrs = (v: Json): JsonObject => json.clone(json.asObject(v) ?? {});

/** `Ok(())` is `undefined`, `Err(e)` is the message. */
const one = (email: string): string | undefined => {
  const attrsJson = `[{"name":"id","type":"string"},{"name":"email","type":"string"${email}}]`;
  const nodes = `[{"name":"doc","content":"text*","attrs":[]},{"name":"text","attrs":${attrsJson}}]`;
  try {
    Schema.parse(`{"topNode":"doc","nodes":${nodes}}`);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
};

describe("schema", () => {
  test("embedded_schema_loads", () => {
    expect(schemaError()).toBeUndefined();
    const s = schema();
    expect(s.nodes[s.top]?.name).toBe("doc");
    expect(s.fragment).toBe("default");
    expect(s.version >= 1).toBe(true);
    const [, p] = must(s.node("paragraph"), "paragraph");
    expect(p.inlineContent(s) && p.marks === undefined && p.blockId).toBe(true);
    const [, cb] = must(s.node("codeBlock"), "codeBlock");
    expect(cb.marks).toEqual([]);
    const [bold] = must(s.mark("bold"), "bold");
    const [, code] = must(s.mark("code"), "code");
    expect(code.excludes.includes(bold)).toBe(true);
    const block = s.resolve("block");
    expect(block === undefined ? undefined : s.nodes[block[0] as number]?.name).toBe("paragraph");
  });

  test("only_the_link_href_takes_relative_urls", () => {
    const s = schema();
    const nodeUrls = s.nodes.flatMap((n) => n.attrs.map((a) => [n.name, a] as const));
    const markUrls = s.marks.flatMap((m) => m.attrs.map((a) => [m.name, a] as const));
    const relative: string[] = [];
    for (const [owner, a] of [...nodeUrls, ...markUrls].filter(([, attr]) => attr.kind === AttrType.Url)) {
      expect(a.schemes.length > 0 && a.maxLength === 2048, `${owner}.${a.name}`).toBe(true);
      if (a.relative) relative.push(`${owner}.${a.name}`);
    }
    expect(relative).toEqual(["link.href"]);
    let ok = false;
    try {
      ok = Schema.parse(SCHEMA_JSON).marks[0]?.attrs[0]?.relative === true;
    } catch {
      ok = false;
    }
    expect(ok).toBe(true);
  });

  test("colwidth_has_one_item_per_spanned_column", () => {
    for (const cell of ["tableCell", "tableHeader"]) {
      const [, spec] = must(schema().node(cell), cell);
      const cw = must(spec.attr("colwidth"), `${cell}.colwidth`);
      expect([cw.maxItems, cw.lengthEquals], cell).toEqual([1000, "colspan"]);
      expect([cw.min, cw.max], cell).toEqual([0.0, 10_000.0]);
      expect(spec.attr("colspan") !== undefined, `${cell}: lengthEquals names an attr of the node`).toBe(true);
    }
  });

  test("required_without_names_one_other_attr_of_a_non_required_attr", () => {
    expect(one(`,"requiredWithout":"id"`)).toBeUndefined();
    for (const bad of [`,"requiredWithout":"email"`, `,"requiredWithout":"name"`, `,"requiredWithout":"id email"`]) {
      const e = one(bad);
      expect(e !== undefined && e.includes("requiredWithout"), bad).toBe(true);
    }
    expect(one(`,"requiredWithout":"id","required":true`)).toBeDefined();
    const [, m] = must(schema().node("mention"), "mention");
    const email = must(m.attr("email"), "mention.email");
    expect([email.required, email.requiredWithout, email.stripOnWrite]).toEqual([false, undefined, true]);
    expect(email.needed()).toBe("`email`");
  });

  test("missing_required_reads_required_and_required_without", () => {
    const [, m] = must(schema().node("mention"), "mention");
    const id = "0190a8f2-7c1d-7a3b-9c2e-0123456789ab";
    const missing = (v: Json): string | undefined => m.missingRequired(attrs(v))?.name;
    expect(missing({ id, email: "a@x.io" })).toBeUndefined();
    expect(missing({ id, email: null })).toBeUndefined();
    expect(missing({ email: "a@x.io" })).toBeUndefined();
    expect(missing({ id: null, label: "Ana" }), "label only: an unresolved mention").toBeUndefined();
    expect(m.hasRequired()).toBe(false);
    const [, p] = must(schema().node("paragraph"), "paragraph");
    expect(p.hasRequired()).toBe(false);
    const [, link] = must(schema().mark("link"), "link");
    expect(link.missingRequired({})?.name).toBe("href");
  });

  // Not in the Rust module: pins the JS spelling of every schema pattern to Rust `regex` behaviour.
  test("schema patterns match like rust regex", () => {
    const s = schema();
    const patterns = new Set<string>();
    for (const n of [...s.nodes, ...s.marks]) {
      for (const a of n.attrs) if (a.pattern !== undefined) patterns.add(a.pattern);
    }
    expect([...patterns].toSorted()).toEqual([
      "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
      "^[A-Za-z0-9_+#.-]{1,32}$",
      "^[A-Za-z0-9_-]{6,64}$",
      "^[a-z][a-z0-9_.-]{0,63}$",
    ]);
    const id = compilePattern("^[A-Za-z0-9_-]{6,64}$");
    expect(id.test("abcdef")).toBe(true);
    expect(id.test("abcdef\n")).toBe(false);
    expect(id.test("abcdé1")).toBe(false);
    const lang = compilePattern("^[A-Za-z0-9_+#.-]{1,32}$");
    expect(lang.test("c++") && lang.test("c#") && lang.test("objective-c.x")).toBe(true);
    expect(lang.test("a b")).toBe(false);
    expect(compilePattern("^\\d+$").test("١٢")).toBe(true);
    expect(compilePattern("^a.b$").test("a\nb")).toBe(false);
    expect(compilePattern("^a.b$").test("a😀b")).toBe(true);
  });
});
