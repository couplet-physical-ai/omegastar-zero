// Floats stored as whole numbers (`2.0`, `0.0`, `100.0`): PostgreSQL jsonb and core's `parseJson` hand them over as
// core `F64` values, and serde_json kept them as floats. Every reader of numbers must accept them and every writer
// must keep them floats. Expectations: `numbers/expected.jsonl`, written by omz-docmodel (Rust) from `cases.jsonl`.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseJson } from "../../../core/index.ts";
import * as json from "../json.ts";
import type { Json, JsonObject } from "../json.ts";
import { Doc, nodeFromJson } from "../model.ts";
import { seedNewBlockIds } from "../ids.ts";
import { repair } from "../repair.ts";
import { HtmlOpts, toHtml } from "../html/mod.ts";
import { toMarkdown } from "../markdown/mod.ts";
import { toText } from "../text.ts";
import { validate } from "../validate.ts";

const lines = (name: string): string[] =>
  readFileSync(new URL(`./numbers/${name}`, import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "");

const cases = lines("cases.jsonl").map((l) => parseJson(l) as JsonObject);
const expected = lines("expected.jsonl").map((l) => parseJson(l) as JsonObject);

function text(v: Json | undefined): string {
  return json.stringify(v ?? null);
}

describe("stored whole-number floats", () => {
  cases.forEach((c, i) => {
    const want = expected[i] as JsonObject;
    test(`case ${i}: ${json.get(c, "op") as string}`, () => {
      seedNewBlockIds(7);
      const input = json.get(c, "input") as Json;
      if (json.get(c, "op") === "validate") {
        let doc: Doc | undefined;
        let error: unknown;
        try {
          doc = validate(input);
        } catch (e) {
          error = e;
        }
        if (json.has(want, "ok")) {
          expect(error).toBeUndefined();
          expect(text((doc as Doc).toJson())).toBe(text(json.get(want, "ok")));
          expect(toText(doc as Doc)).toBe(json.get(want, "text") as string);
          expect(toHtml(doc as Doc, HtmlOpts.default())).toBe(json.get(want, "html") as string);
          expect(toMarkdown(doc as Doc)).toBe(json.get(want, "md") as string);
        } else {
          expect(String(error)).toBe(json.get(want, "display") as string);
          expect(text((error as { toJSON(): Json }).toJSON())).toBe(text(json.get(want, "err")));
        }
      } else {
        const d = repair(nodeFromJson(input));
        expect(text(d.toJson())).toBe(text(json.get(want, "ok")));
        expect(toHtml(d, HtmlOpts.default())).toBe(json.get(want, "html") as string);
        expect(toMarkdown(d)).toBe(json.get(want, "md") as string);
      }
    });
  });
});
