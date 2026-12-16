import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { MAX_EMAIL, MAX_GROUP_DESCRIPTION, MAX_GROUP_NAME, MAX_NAME, MAX_TITLE, PROFILE_LIMITS } from "./rules";

const crate = new URL("../../../../crates/omz-people/src/", import.meta.url);
const rust = readFileSync(new URL("validation.rs", crate), "utf8");
const handlers = readFileSync(new URL("handlers.rs", crate), "utf8");

describe("People rules follow the server", () => {
  it("uses the limits of validation.rs", () => {
    expect(rust).toContain(`const MAX_NAME: usize = ${MAX_NAME};`);
    expect(rust).toContain(`const MAX_EMAIL: usize = ${MAX_EMAIL};`);
    expect(rust).toContain(`validate_text(title, ${MAX_TITLE}, "invalid_title")`);
    expect(rust).toContain(`trimmed.len() > ${MAX_GROUP_NAME}`);
  });

  it("limits each profile field as validate_update does", () => {
    for (const [field, { max, code }] of Object.entries(PROFILE_LIMITS)) {
      expect(rust, field).toMatch(new RegExp(`validate_text\\(\\w+, ${max}, "${code}"\\)`));
    }
  });

  it("limits a group description as validate_description does", () => {
    expect(handlers).toContain(`description.chars().count() > ${MAX_GROUP_DESCRIPTION}`);
  });
});
