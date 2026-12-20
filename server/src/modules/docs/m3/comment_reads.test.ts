import { describe, expect, test } from "bun:test";

import { ListQuery, f64, jsonText } from "../../../core/index.ts";
import * as commentReads from "./comment_reads.ts";
import { CommentFilter } from "./comment_reads.ts";
import * as comments from "./comments/index.ts";
import { CommentKind } from "./comments/index.ts";
import { ADA, Fixture, pageComment } from "./pg_tests_fixture.ts";

describe("comment reads", () => {
  test("the resolved filter takes false true or all", () => {
    const open = CommentFilter.parse(CommentKind.Inline, "false");
    expect(open.resolved).toBe(false);
    expect(open.kind).toBe(CommentKind.Inline);
    expect(CommentFilter.parse(null, " true ").resolved).toBe(true);
    for (const all of [null, "", "all"]) {
      expect(CommentFilter.parse(null, all).resolved).toBeNull();
    }
    expect(() => CommentFilter.parse(null, "yes")).toThrow();
  });
});

// Not in the Rust. A stored float such as `1.0` reads back as serde wrote it.
// Only listed roots carry `replies` and `reply_count`, per `skip_serializing_if = "Option::is_none"`.
describe("comment reads (database)", () => {
  test("stored floats keep their text and replies are absent outside lists", async () => {
    const fx = await Fixture.create();
    if (fx === null) {
      return;
    }
    try {
      const ada = await fx.caller(ADA);
      const body = {
        type: "doc",
        content: [
          {
            type: "orderedList",
            attrs: { start: f64(1) },
            content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }] }],
          },
        ],
      };
      const made = await comments.create(fx.state, ada, fx.page, { ...pageComment(""), body: body as never });
      const one = await commentReads.one(fx.state, ada, made.id);
      const text = jsonText(one);
      expect(text).toContain('"start":1.0,');
      expect(one.markdown).toBe("1. one\n");
      expect(Object.hasOwn(one, "replies")).toBe(false);
      expect(Object.hasOwn(one, "reply_count")).toBe(false);
      expect(text.endsWith('"deleted":false,"reactions":[]}')).toBe(true);
      const listed = await commentReads.list(fx.state, ada, fx.page, new ListQuery(), CommentFilter.default());
      const root = listed.items[0];
      expect(root?.id).toBe(made.id);
      expect(jsonText(root)).toContain('"start":1.0,');
      expect(jsonText(root).endsWith('"reactions":[],"replies":[],"reply_count":0}')).toBe(true);
      expect(listed.next_cursor).toBeNull();
    } finally {
      await fx.close();
    }
  });
});
