import { describe, expect, test } from "bun:test";

import { f64, jsonText, uuidFromU128 } from "../../../../core/index.ts";
import { Kind as NotifyKind } from "../../../notify/index.ts";

import { Kind, Outgoing } from "./index.ts";
import { notification, type PageLine } from "./message.ts";

const PAGE = uuidFromU128(0x10n);
const BY = uuidFromU128(0x20n);

function line(title: string): PageLine {
  return { title, space_key: "ENG" };
}

function heading(kind: Kind, comment: string | null, level: string | null): string {
  const item = Outgoing.new(uuidFromU128(1n), kind, PAGE);
  item.comment_id = comment;
  if (level !== null) {
    item.data["level"] = level;
  }
  return notification(item, BY, "Ada", line(" Plan ")).title;
}


describe("m3::notify::message", () => {
  test("each kind says who did what on which page", () => {
    const ON = uuidFromU128(3n);
    const OFF = null;
    const cases: [Kind, string | null, string | null, string][] = [
      [Kind.Mention, ON, null, "Ada mentioned you in a comment on Plan"],
      [Kind.Mention, OFF, null, "Ada mentioned you in Plan"],
      [Kind.Comment, ON, null, "Ada commented on Plan"],
      [Kind.Reply, ON, null, "Ada replied on Plan"],
      [Kind.WatchUpdate, OFF, null, "Ada edited Plan"],
      [Kind.Share, OFF, null, "Ada shared Plan with you"],
      [Kind.AccessRequest, OFF, "edit", "Ada asks for edit access to Plan"],
      [Kind.AccessRequest, OFF, null, "Ada asks for view access to Plan"],
      [Kind.AccessGranted, OFF, "comment", "Ada gave you comment access to Plan"],
    ];
    for (const [kind, comment, level, want] of cases) {
      expect(heading(kind, comment, level)).toBe(want);
    }
  });

  test("the notification links the page and carries its ids", () => {
    const item = Outgoing.new(uuidFromU128(1n), Kind.Mention, PAGE);
    item.comment_id = uuidFromU128(3n);
    item.excerpt = "look";
    item.data["thread_id"] = "t";
    let note = notification(item, BY, "Ada", line("Plan"));
    expect(note.kind).toBe(NotifyKind.DocsMention);
    expect(note.body).toBe("look");
    expect(note.url).toBe(`/docs/pages/${PAGE}`);
    expect(note.actor).toBe(BY);
    expect(note.thread).toBe(`docs:${PAGE}`);
    expect(note.data).toEqual({
      page_id: PAGE,
      space_key: "ENG",
      docs_kind: "mention",
      comment_id: uuidFromU128(3n),
      thread_id: "t",
    });
    // serde_json's Map serializes its keys sorted.
    expect(jsonText(note.data)).toBe(
      `{"comment_id":"${uuidFromU128(3n)}","docs_kind":"mention","page_id":"${PAGE}","space_key":"ENG","thread_id":"t"}`,
    );
    const plain = Outgoing.new(uuidFromU128(1n), Kind.Share, PAGE);
    note = notification(plain, BY, "Ada", line("  "));
    expect(note.title).toBe("Ada shared Untitled with you");
    expect(note.body).toBe("Untitled");
    expect((note.data as Record<string, unknown>)["comment_id"]).toBeUndefined();
  });

  // Not in the Rust: data is a serde_json Map, so nested objects sort too and floats keep serde's text.
  test("notification data sorts nested keys and keeps floats", () => {
    const item = Outgoing.new(uuidFromU128(1n), Kind.Share, PAGE);
    item.data["z"] = { b: f64(1), a: 2 };
    item.data["level"] = "edit";
    const note = notification(item, BY, "Ada", line("Plan"));
    expect(jsonText(note.data)).toBe(
      `{"docs_kind":"share","level":"edit","page_id":"${PAGE}","space_key":"ENG","z":{"a":2,"b":1.0}}`,
    );
  });
});
