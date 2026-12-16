import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { MAX_EMAIL, MAX_GROUP_NAME, MAX_NAME, MAX_TITLE } from "./rules";

const rust = readFileSync(new URL("../../../../crates/omz-people/src/validation.rs", import.meta.url), "utf8");

describe("People rules follow the server", () => {
  it("uses the limits of validation.rs", () => {
    expect(rust).toContain(`const MAX_NAME: usize = ${MAX_NAME};`);
    expect(rust).toContain(`const MAX_EMAIL: usize = ${MAX_EMAIL};`);
    expect(rust).toContain(`validate_text(title, ${MAX_TITLE}, "invalid_title")`);
    expect(rust).toContain(`trimmed.len() > ${MAX_GROUP_NAME}`);
  });
});
