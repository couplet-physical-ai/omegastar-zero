import { describe, expect, test } from "bun:test";

import { deserializeJson, queryFromUri, SerdeError } from "../../../core/index.ts";

import { checkEmoji, ReactionInSchema, TargetKind } from "./reactions.ts";

/** The value, or `err <kind>` when serde refuses it (`data`: 422 for a body, 400 for a query). */
function run(f: () => unknown): unknown {
  try {
    return f();
  } catch (e) {
    if (e instanceof SerdeError) return `err ${e.kind}`;
    throw e;
  }
}

const body = (v: unknown) => run(() => deserializeJson(new TextEncoder().encode(JSON.stringify(v)), ReactionInSchema));

const query = (q: string) => run(() => queryFromUri(`/r?${q}`, ReactionInSchema));

describe("m3::reactions", () => {
  test("emoji are short and have no spaces", () => {
    for (const good of ["👍", "a", "x".repeat(64), "🎉🎉"]) {
      expect(() => checkEmoji(good)).not.toThrow();
    }
    for (const bad of ["", " ", "a b", "x\u{7}", "x".repeat(65), "\n"]) {
      expect(() => checkEmoji(bad)).toThrow();
    }
    expect(TargetKind.asStr(TargetKind.Page)).toBe("page");
    expect(TargetKind.asStr(TargetKind.Comment)).toBe("comment");
  });

  // Not in the Rust: `ReactionIn` has no Option and denies unknown fields, as a JSON body and as a query.
  test("a reaction names every field and nothing else", () => {
    const id = "01930000-0000-7000-8000-0000000000b0";
    expect(body({ target_kind: "page", target_id: id.toUpperCase(), emoji: "x" })).toEqual({
      target_kind: "page",
      target_id: id,
      emoji: "x",
    });
    expect(body({ target_kind: "page", target_id: id })).toBe("err data");
    expect(body({ target_kind: "page", target_id: id, emoji: null })).toBe("err data");
    expect(body({ target_kind: "space", target_id: id, emoji: "x" })).toBe("err data");
    expect(body({ target_kind: "page", target_id: id, emoji: "x", n: 1 })).toBe("err data");
    expect(query(`target_kind=comment&target_id=${id}&emoji=%F0%9F%91%8D`)).toEqual({
      target_kind: "comment",
      target_id: id,
      emoji: "👍",
    });
    expect(query(`target_kind=page&target_id=${id}`)).toBe("err data");
    expect(query(`target_kind=page&target_id=${id}&emoji=x&emoji=y`)).toBe("err data");
    expect(query(`target_kind=page&target_id=${id}&emoji=x&n=1`)).toBe("err data");
  });
});
