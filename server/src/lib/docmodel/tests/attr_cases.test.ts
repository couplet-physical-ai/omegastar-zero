// Closed attr cases from `schema/attr-cases.json` and this library's rows, checked through `repair` and `validate`.
// Hostile values must not reach a `style` or `class` attribute.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { HtmlOpts, Node, docSchema, nodeFromJson, repair, toHtml } from "../index.ts";
import type { Json } from "../index.ts";
import * as json from "../json.ts";
import { tests as html } from "./attr_cases/html.ts";
import { tests as probe } from "./attr_cases/probe.ts";
import { LOCAL, Row, check, itemRows, lookupRows, ruleOk, unknown } from "./attr_cases/rows.ts";

/**
 * The editor's shared cases (docs-editor 6c0a0da2, sha256 2cce8460…94a6): the authority for clamp vs reset.
 * A row may carry `with`, the node's other attrs: it runs as `{...with, [attr]: value}`. */
const SHARED = readFileSync(new URL("../../../../../contract/docs/schema/attr-cases.json", import.meta.url), "utf8");

/** `{:?}` of an `Option<String>`. */
const dbg = (s: string | undefined): string => (s === undefined ? "None" : `Some(${JSON.stringify(s)})`);

function run(rows: readonly Row[]): string[] {
  const out: string[] = [];
  for (const r of rows) {
    const e = check(r);
    if (e !== undefined) {
      out.push(`${dbg(r.node ?? r.mark)}.${r.attr} = ${json.stringify(r.value)}: ${e} (${dbg(r.note)})`);
    }
  }
  return out;
}

function sharedRows(): Row[] {
  let rows: Row[];
  try {
    rows = Row.listFromStr(SHARED);
  } catch (e) {
    throw new Error(`attr-cases.json rows: ${String(e)}`, { cause: e });
  }
  expect(rows.length, "attr-cases.json changed: check the new rows here").toBe(324);
  expect(rows.filter((r) => r.with !== undefined).length, "rows carrying the node's other attrs").toBe(23);
  const odd = rows.filter((r) => !ruleOk(r));
  expect(odd, "rules are keep | clamp | default | lowercase (clean = value lowercased)").toEqual([]);
  return rows;
}

/** Every `owner.attr` of the schema (nodes and marks). */
function allAttrs(): Set<string> {
  const s = docSchema();
  const nodes = s.nodes.flatMap((n) => n.attrs.map((a) => `${n.name}.${a.name}`));
  const marks = s.marks.flatMap((m) => m.attrs.map((a) => `${m.name}.${a.name}`));
  return new Set([...nodes, ...marks].filter((k) => !k.endsWith(".blockId")));
}

/** Tags and attribute names only: what a value must never change. */
function skeleton(h: string): string {
  return h.replace(/="[^"]*"/gu, '=""').replace(/>[^<]*</gu, "><");
}

function render(lang: string, emoji: string, tone: string): string {
  const status: Json = { type: "status", attrs: { text: "s", tone } };
  const doc: Json = {
    type: "doc",
    content: [
      {
        type: "codeBlock",
        attrs: { blockId: "cbkey00001", language: lang },
        content: [{ type: "text", text: "x" }],
      },
      {
        type: "panel",
        attrs: { blockId: "pnkey00001", emoji },
        content: [{ type: "paragraph", attrs: { blockId: "pakey00001" } }],
      },
      { type: "paragraph", attrs: { blockId: "pbkey00001" }, content: [status] },
    ],
  };
  let node: Node;
  try {
    node = nodeFromJson(doc);
  } catch {
    node = Node.default();
  }
  return toHtml(repair(node), HtmlOpts.default());
}

describe("tests", () => {
  test("shared_cases_agree_with_repair_and_validate", () => {
    const rows = sharedRows();
    const foreign = rows.filter((r) => unknown(r)).map((r) => `${dbg(r.node)}.${r.attr}`);
    expect(foreign, "rows for attrs this schema does not have").toEqual([]);
    const covered = new Set(rows.map((r) => `${r.node ?? r.mark ?? ""}.${r.attr}`));
    const missing = [...allAttrs()].filter((k) => !covered.has(k)).toSorted(json.cmpStr);
    console.error(`attrs without a shared row: ${JSON.stringify(missing)}`);
    const failures = run(rows);
    expect(
      failures.length,
      `${failures.length} of ${rows.length} shared rows disagree:\n${failures.join("\n")}`,
    ).toBe(0);
  });

  test("local_cases_agree_with_repair_and_validate", () => {
    let rows: Row[];
    try {
      rows = Row.listFromStr(LOCAL);
    } catch (e) {
      throw new Error(`LOCAL: ${String(e)}`, { cause: e });
    }
    rows.push(...lookupRows());
    rows.push(...itemRows());
    expect(
      rows.every((r) => !unknown(r)),
      "a local row names an attr the schema lacks",
    ).toBe(true);
    const failures = run(rows);
    expect(
      failures.length,
      `${failures.length} of ${rows.length} local rows disagree:\n${failures.join("\n")}`,
    ).toBe(0);
  });

  test("lookup_keys_render_as_plain_data", () => {
    const plain = render("rust", "x", "neutral");
    for (const key of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      const h = render(key, key, key);
      expect(skeleton(h), `${key} changed the structure:\n${h}`).toBe(skeleton(plain));
      expect(h.includes(`<code class="language-${key}">`), `${key}: one class token\n${h}`).toBe(true);
      expect(h.includes('data-tone="neutral"'), `${key} as a tone resets to neutral\n${h}`).toBe(true);
    }
  });
});

describe("html", html);
describe("probe", probe);
