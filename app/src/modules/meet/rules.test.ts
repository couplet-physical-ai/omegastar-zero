import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { validate } from "../../ui";
import { MAX_TITLE, startRules } from "./rules";

const handlers = readFileSync(new URL("../../../../server/src/modules/meet/handlers.ts", import.meta.url), "utf8");

describe("Meetings rules follow the server", () => {
  it("uses the title limit of handlers.ts", () => {
    expect(handlers).toContain(`const MAX_TITLE = ${MAX_TITLE};`);
    expect(handlers).toContain(`trimmed === "" || [...trimmed].length > MAX_TITLE`);
  });

  it("asks for a title and a time it can read", () => {
    expect(validate({ title: "  ", when: "", guests: true }, startRules)).toEqual({ title: "Title is required." });
    expect(validate({ title: "x".repeat(MAX_TITLE + 1), when: "", guests: true }, startRules)).toHaveProperty("title");
    expect(validate({ title: "Review", when: "2026-12-17T09:30", guests: true }, startRules)).toEqual({});
  });
});
