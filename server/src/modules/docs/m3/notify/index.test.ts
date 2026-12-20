import { describe, expect, test } from "bun:test";

import { Category, Kind as NotifyKind, model } from "../../../notify/index.ts";

import { uuidFromU128 } from "../../../../core/index.ts";
import { dedupe, EXCERPT_CHARS, excerpt, Kind, Outgoing, people } from "./index.ts";

const ALL: Kind[] = [
  Kind.Mention,
  Kind.Comment,
  Kind.Reply,
  Kind.WatchUpdate,
  Kind.Share,
  Kind.AccessRequest,
  Kind.AccessGranted,
];

function id(n: number): string {
  return uuidFromU128(BigInt(n));
}

function item(person: number, kind: Kind, comment: number | null): Outgoing {
  const out = Outgoing.new(id(person), kind, id(9));
  out.comment_id = comment === null ? null : id(comment);
  return out;
}


/** `n` letters then `tail`. */
function at(n: number, tail: string): string {
  return `${"a".repeat(n)}${tail}`;
}

/** Rust's `excerpt`, reading the whole text: trim, then the first EXCERPT_CHARS characters. */
function whole(text: string): string | null {
  const trimmed = text.trim();
  return trimmed === "" ? null : Array.from(trimmed).slice(0, EXCERPT_CHARS).join("");
}

describe("m3::notify", () => {
  test("every kind has its name and its inbox kind", () => {
    const want: [string, NotifyKind, string][] = [
      ["mention", NotifyKind.DocsMention, "docs.mention"],
      ["comment", NotifyKind.DocsComment, "docs.comment"],
      ["reply", NotifyKind.DocsComment, "docs.comment"],
      ["watch_update", NotifyKind.DocsWatch, "docs.watch"],
      ["share", NotifyKind.DocsShare, "docs.share"],
      ["access_request", NotifyKind.DocsAccessRequest, "docs.access_request"],
      ["access_granted", NotifyKind.DocsShare, "docs.share"],
    ];
    ALL.forEach((kind, i) => {
      const [name, inbox, wire] = want[i] ?? ["", NotifyKind.Test, ""];
      expect(Kind.name(kind)).toBe(name);
      expect(Kind.notifyKind(kind)).toBe(inbox);
      expect(model.kindAsStr(Kind.notifyKind(kind))).toBe(wire);
      expect(model.kindCategory(Kind.notifyKind(kind))).toBe(Category.Generic);
      expect(model.preferencesAllows(model.defaultPreferences(), Kind.notifyKind(kind))).toBe(true);
      const off: model.Preferences = { ...model.defaultPreferences(), docs: false };
      expect(model.preferencesAllows(off, Kind.notifyKind(kind))).toBe(false);
    });
  });

  test("equal kinds keep the first", () => {
    const first = item(3, Kind.Share, null);
    first.data["level"] = "view";
    const second = item(3, Kind.Share, null);
    second.data["level"] = "edit";
    const kept = dedupe([first, second]);
    expect(kept.length).toBe(1);
    expect(kept[0]?.data["level"]).toBe("view");
  });

  test("one comment tells each person once with the strongest kind", () => {
    const items = [
      item(1, Kind.Comment, 5),
      item(1, Kind.Reply, 5),
      item(1, Kind.Mention, 5),
      item(1, Kind.Reply, 5),
      item(2, Kind.Reply, 5),
      item(2, Kind.Comment, 5),
      item(2, Kind.Reply, 6),
      item(3, Kind.Share, null),
      item(3, Kind.WatchUpdate, null),
      item(3, Kind.Share, null),
      item(3, Kind.AccessRequest, null),
      item(3, Kind.AccessGranted, null),
    ];
    const kept = dedupe(items).map((o) => [o.person_id, o.kind]);
    expect(kept).toEqual([
      [id(1), Kind.Mention],
      [id(2), Kind.Reply],
      [id(2), Kind.Reply],
      [id(3), Kind.Share],
      [id(3), Kind.WatchUpdate],
      [id(3), Kind.AccessRequest],
      [id(3), Kind.AccessGranted],
    ]);
  });

  test("an excerpt of a whole page's text reads only up to the cut and equals trim then take", () => {
    for (const text of [
      "",
      "   ",
      " x ",
      at(EXCERPT_CHARS - 1, "  "),
      at(EXCERPT_CHARS - 1, " \n b"),
      at(EXCERPT_CHARS - 2, "  b"),
      at(EXCERPT_CHARS, "   "),
      at(EXCERPT_CHARS + 5, " "),
      ` \u{a0}${"😀".repeat(EXCERPT_CHARS + 3)}`,
      `${"word ".repeat(40)}`,
      "Body text of the plan, with words.\n ".repeat(110_000),
    ]) {
      expect(excerpt(text)).toBe(whole(text));
    }
  });

  test("excerpts are trimmed and cut at the limit", () => {
    expect(excerpt("  \n ")).toBeNull();
    expect(excerpt(" hi ")).toBe("hi");
    const long = "é".repeat(EXCERPT_CHARS + 5);
    expect(Array.from(excerpt(long) ?? "").length).toBe(EXCERPT_CHARS);
    const exact = "x".repeat(EXCERPT_CHARS);
    expect(excerpt(exact)).toBe(exact);
  });

  test("people are listed once in id order", () => {
    const items = [item(3, Kind.Share, null), item(1, Kind.Share, null), item(3, Kind.Mention, null)];
    expect(people(items)).toEqual([id(1), id(3)]);
    const fresh = Outgoing.new(id(1), Kind.Share, id(2));
    expect(fresh.data).toEqual({});
    expect(fresh.excerpt).toBeNull();
  });
});
