import { describe, expect, test } from "bun:test";

import { defaultRemoteName, isPluginId } from "./index.ts";

describe("plugins", () => {
  test("plugin_ids_are_two_to_four_lowercase_parts", () => {
    const long = `acme.${"b".repeat(41)}`;
    const longer = `acme.${"b".repeat(42)}`;
    const good = ["acme.board", "a.b", "acme.b-c", "acme.b.c.d", "a1.2b", long];
    for (const id of good) expect(isPluginId(id), id).toBe(true);
    const bad = [
      "acme",
      ".board",
      "acme.",
      "acme.b.c.d.e",
      "Acme.board",
      "acme.Board",
      "acme.-b",
      "acme.b_c",
      "ac-me.board",
      "acme..b",
      longer,
    ];
    for (const id of bad) expect(isPluginId(id), id).toBe(false);
    expect(defaultRemoteName("acme.big-board")).toBe("acme_big_board");
  });
});
