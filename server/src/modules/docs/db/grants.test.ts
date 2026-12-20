import { describe, expect, test } from "bun:test";

import { deserializeJsonText, OmzError, SerdeError } from "../../../core/index.ts";

import { Level } from "../caller.ts";
import { GrantIn, normalizeAll } from "./grants.ts";

const ID = "018f0000-0000-7000-8000-0000000000aa";

function grant(principal: string, level: Level): GrantIn {
  return { principal, level };
}

describe("grants", () => {
  test("grants keep each principal once at its highest level", () => {
    const grants = [
      grant(`person:${ID.toUpperCase()}`, Level.View),
      grant("Everyone", Level.Comment),
      grant(`person:${ID}`, Level.Edit),
      grant("everyone", Level.View),
    ];
    expect(normalizeAll(grants)).toEqual([
      [`person:${ID}`, Level.Edit],
      ["everyone", Level.Comment],
    ]);
    expect(normalizeAll([])).toEqual([]);
  });

  test("grants in no accepted form are all named", () => {
    const grants = [grant("everyone", Level.View), grant("b@x", Level.Edit), grant("a", Level.View)];
    let error: OmzError | null = null;
    try {
      normalizeAll(grants);
    } catch (thrown) {
      error = OmzError.from(thrown);
    }
    expect(error).not.toBeNull();
    expect(error?.body().error.code).toBe("docs_principal_form");
    expect(error?.message.endsWith(": a, b@x"), String(error?.message)).toBe(true);
  });

  test("grants in refuse unknown fields", () => {
    const ok = deserializeJsonText('{"principal":"everyone","level":"edit"}', GrantIn);
    expect(ok).toEqual(grant("everyone", Level.Edit));
    for (const text of ['{"principal":"everyone","level":"edit","x":1}', '{"principal":"everyone","level":"owner"}']) {
      let kind: string | null = null;
      try {
        deserializeJsonText(text, GrantIn);
      } catch (e) {
        if (e instanceof SerdeError) kind = e.kind;
      }
      expect([text, kind]).toEqual([text, "data"]);
    }
  });
});
