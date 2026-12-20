import { describe, expect, test } from "bun:test";

import { NIL_UUID, OmzError } from "../../../core/index.ts";

import { Level } from "../caller.ts";
import { cacheHeaders, etag, notModified, PageAccess, SpaceAccess } from "./acl.ts";

function page(level: Level): PageAccess {
  return new PageAccess({
    page_id: NIL_UUID,
    space_id: NIL_UUID,
    space_key: "ENG",
    parent_id: null,
    acl_id: NIL_UUID,
    own_acl: false,
    trashed: false,
    archived: false,
    level,
    break_glass: false,
    sees_all: false,
  });
}

function space(level: Level | null): SpaceAccess {
  return new SpaceAccess({
    space_id: NIL_UUID,
    key: "ENG",
    acl_id: NIL_UUID,
    kind: "team",
    archived: false,
    level,
    sees_all: false,
  });
}

function code(run: () => unknown): string {
  try {
    run();
    return "ok";
  } catch (error) {
    return OmzError.from(error).body().error.code;
  }
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe("acl", () => {
  test("a level allows what it reaches and an archive only reading or admins", () => {
    const cases: [Level, boolean, Level, string][] = [
      [Level.View, false, Level.View, "ok"],
      [Level.View, false, Level.Comment, "docs_level_required"],
      [Level.Comment, false, Level.Comment, "ok"],
      [Level.Edit, false, Level.Admin, "docs_level_required"],
      [Level.Admin, false, Level.Admin, "ok"],
      [Level.View, true, Level.View, "ok"],
      [Level.Edit, true, Level.View, "ok"],
      [Level.Edit, true, Level.Comment, "docs_archived"],
      [Level.Edit, true, Level.Edit, "docs_archived"],
      [Level.Comment, true, Level.Edit, "docs_level_required"],
      [Level.Admin, true, Level.Edit, "ok"],
      [Level.Admin, true, Level.Admin, "ok"],
    ];
    for (const [level, archived, needed, want] of cases) {
      const onPage = new PageAccess({ ...page(level), archived });
      const onSpace = new SpaceAccess({ ...space(level), archived });
      expect(
        [code(() => onPage.require(needed)), code(() => onSpace.require(needed))],
        `${level} archived=${archived} needs ${needed}`,
      ).toEqual([want, want]);
    }
    expect(code(() => space(null).require(Level.View))).toBe("docs_level_required");
  });

  test("etags hash every part with its length", () => {
    const tag = etag([bytes("ab"), bytes("c")]);
    expect(tag.length).toBe(34);
    expect(tag.startsWith('"') && tag.endsWith('"')).toBe(true);
    expect(/^[0-9a-f]+$/i.test(tag.replaceAll('"', ""))).toBe(true);
    expect(tag).toBe(etag([bytes("ab"), bytes("c")]));
    expect(tag).not.toBe(etag([bytes("a"), bytes("bc")]));
    expect(tag).not.toBe(etag([bytes("abc")]));
    expect(etag([])).toBe('"e3b0c44298fc1c149afbf4c8996fb924"');
  });

  test("if none match names the tag weakly strongly or with a star", () => {
    const tag = '"abc"';
    const cases: [string | null, boolean][] = [
      [null, false],
      ['"abc"', true],
      ['W/"abc"', true],
      ['"x", "abc"', true],
      ["*", true],
      ['"abd"', false],
      ["", false],
    ];
    for (const [headerValue, want] of cases) {
      const headers = new Headers();
      if (headerValue !== null) headers.set("if-none-match", headerValue);
      expect(notModified(headers, tag), String(headerValue)).toBe(want);
    }
    // `"abc"\xff`: a header value that is not visible ASCII never matches.
    const opaque = new Headers();
    opaque.set("if-none-match", '"abc"\u00ff');
    expect(notModified(opaque, tag)).toBe(false);
  });

  // TS only: Fetch joins repeated lines with ", "; the joined list is checked whole, so a one-line list keeps
  // Rust's answer (repeated lines are the documented edge, see `notModified`).
  test("if none match checks every tag of repeated header lines", () => {
    const tag = '"abc"';
    const twice = new Headers();
    twice.append("if-none-match", '"x"');
    twice.append("if-none-match", 'W/"abc"');
    expect(twice.get("if-none-match")).toBe('"x", W/"abc"');
    expect(notModified(twice, tag)).toBe(true);
    expect(notModified('"x", "abc"', tag)).toBe(true);
    expect(notModified('"x", "y"', tag)).toBe(false);
    expect(notModified(null, tag)).toBe(false);
  });

  test("cache headers carry the tag and ask for revalidation", () => {
    const [[etagName, etagValue], [cacheName, cacheValue]] = cacheHeaders('"abc"') as [
      [string, string],
      [string, string],
    ];
    expect([etagName, etagValue]).toEqual(["etag", '"abc"']);
    expect([cacheName, cacheValue]).toEqual(["cache-control", "private, no-cache"]);
    const [[, fallback]] = cacheHeaders("bad\ntag") as [[string, string]];
    expect(fallback).toBe('"0"');
  });
});
