import { describe, expect, test } from "bun:test";

import { MAX_TABLE_CELLS } from "../../lib/docmodel/index.ts";

import { limits } from "./limits.ts";

describe("limits", () => {
  test("me reports the limits the writes enforce", () => {
    const l = limits();
    expect(l.max_depth).toBe(100);
    expect(l.max_content_bytes).toBe(4_194_304);
    expect(l.max_message_bytes).toBe(65_536);
    expect(l.max_body_bytes).toBe(8_388_608);
    expect(l.max_copy_pages).toBe(500);
    expect(l.max_title_chars).toBe(500);
    expect(l.max_table_cells).toBe(MAX_TABLE_CELLS);
  });
});
