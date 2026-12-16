// @vitest-environment jsdom
// GET /labels under a work budget: short and empty pages with a cursor are not the end; a stale cursor starts over.

import { describe, expect, it, vi } from "vitest";
import { ConnectError } from "../host/connect";
import { gatherLabels, MAX_EMPTY } from "./labels";
import type { Label, ListOut } from "./types";

const L = (...names: string[]): Label[] => names.map((name) => ({ name, count: 1, count_capped: false }));

/** A server answering from a script: cursor → page (the first page is ""). */
function script(pages: Record<string, ListOut<Label> | Error>) {
  const get = vi.fn(async (_q: string, cursor: string | null) => {
    const p = pages[cursor ?? ""];
    if (p instanceof Error) throw p;
    return p!;
  });
  return get;
}
const stale = () => new ConnectError({ status: 400, code: "docs_cursor_stale", message: "That list moved on", hint: "" });

describe("gathering labels", () => {
  it("keeps paging through short and empty pages that carry a cursor; only a missing cursor ends it", async () => {
    const get = script({ "": { items: L("alpha"), next_cursor: "a" }, a: { items: [], next_cursor: "b" }, b: { items: L("beta", "bravo"), next_cursor: null } });
    expect(await gatherLabels("", 6, null, get!)).toEqual({ items: L("alpha", "beta", "bravo"), cursor: null });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it(`stops after ${MAX_EMPTY} empty pages in a row with the cursor kept (the caller offers "show more", never "no labels")`, async () => {
    const get = script({ "": { items: [], next_cursor: "a" }, a: { items: [], next_cursor: "b" }, b: { items: [], next_cursor: "c" }, c: { items: L("zulu"), next_cursor: null } });
    expect(await gatherLabels("", 6, null, get!)).toEqual({ items: [], cursor: "c" });
    expect(await gatherLabels("", 6, "c", get!)).toEqual({ items: L("zulu"), cursor: null });
  });

  it("stops once it has enough, cursor kept", async () => {
    const get = script({ "": { items: L("a", "b", "c"), next_cursor: "c" } });
    expect(await gatherLabels("", 2, null, get!)).toEqual({ items: L("a", "b", "c"), cursor: "c" });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("a stale cursor (400 docs_cursor_stale) quietly starts over from the first page; other errors still throw", async () => {
    const get = script({ "": { items: L("alpha", "beta"), next_cursor: null }, old: stale() });
    expect(await gatherLabels("", 6, "old", get!)).toEqual({ items: L("alpha", "beta"), cursor: null });
    expect(get.mock.calls.map((c) => c[1])).toEqual(["old", null]);
    const broken = script({ "": new ConnectError({ status: 500, code: "server_error", message: "boom", hint: "" }) });
    await expect(gatherLabels("", 6, null, broken!)).rejects.toThrow("boom");
  });
});
