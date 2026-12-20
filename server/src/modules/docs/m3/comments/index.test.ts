// Not in the Rust: the request structs' serde rules (Option, deny_unknown_fields) held by their schemas, read
// through core's serde layer as axum's `Json` and `Query` read them.
import { describe, expect, test } from "bun:test";

import { deserializeJson, queryFromUri, SerdeError } from "../../../../core/index.ts";

import { CommentPatchSchema, NewCommentSchema, PageListSchema } from "./index.ts";

const ID = "01930000-0000-7000-8000-0000000000b0";
const BRACED = "{01930000-0000-7000-8000-0000000000B0}";

/** The value, or `err <kind>` when serde refuses it (`data`: 422 for a body, 400 for a query). */
function run(f: () => unknown): unknown {
  try {
    return f();
  } catch (e) {
    if (e instanceof SerdeError) return `err ${e.kind}`;
    throw e;
  }
}

const newComment = (v: unknown) => run(() => deserializeJson(new TextEncoder().encode(JSON.stringify(v)), NewCommentSchema));
const patch = (v: unknown) => run(() => deserializeJson(new TextEncoder().encode(JSON.stringify(v)), CommentPatchSchema));
const pageList = (query: string) => run(() => queryFromUri(`/c?${query}`, PageListSchema));

describe("m3::comments request schemas", () => {
  test("a new comment's options take missing or null, and its body is required", () => {
    const missing = newComment({ body: "hi" });
    expect(missing).toEqual({ id: null, kind: null, body: "hi", parent_id: null, anchor: null });
    expect(newComment({ id: null, kind: null, body: "hi", parent_id: null, anchor: null })).toEqual(missing);
    const present = newComment({
      id: BRACED,
      kind: "inline",
      body: { type: "doc" },
      parent_id: ID,
      anchor: { quote: "q" },
    });
    expect(present).toEqual({ id: ID, kind: "inline", body: { type: "doc" }, parent_id: ID, anchor: { quote: "q" } });
    // `body: Value` is required, but JSON null is a Value.
    expect((newComment({ body: null }) as { body: unknown }).body).toBeNull();
    expect(newComment({ id: ID })).toBe("err data");
    // deny_unknown_fields
    expect(newComment({ body: "hi", extra: 1 })).toBe("err data");
    expect(newComment({ body: "hi", kind: "thread" })).toBe("err data");
    expect(newComment({ body: "hi", id: "nope" })).toBe("err data");
  });

  test("a comment patch needs its body and nothing else", () => {
    expect(patch({ body: "x" })).toEqual({ body: "x" });
    expect(patch({ body: null })).toEqual({ body: null });
    expect(patch({})).toBe("err data");
    expect(patch({ body: "x", kind: "page" })).toBe("err data");
  });

  test("the list query's fields are all optional", () => {
    expect(pageList("")).toEqual({ limit: null, cursor: null, kind: null, resolved: null });
    expect(pageList("limit=%2B7&cursor=c&kind=page&resolved=all&other=x")).toEqual({
      limit: 7,
      cursor: "c",
      kind: "page",
      resolved: "all",
    });
    expect((pageList("limit=4294967295") as { limit: number }).limit).toBe(4_294_967_295);
    for (const bad of ["", "-1", "1.5", "%201", "abc", "4294967296", "%2B"]) {
      expect([bad, pageList(`limit=${bad}`)]).toEqual([bad, "err data"]);
    }
    expect(pageList("kind=")).toBe("err data");
    expect(pageList("kind=page&kind=inline")).toBe("err data");
  });
});
