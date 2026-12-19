import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { MAX_EMAIL, MAX_GROUP_DESCRIPTION, MAX_GROUP_NAME, MAX_NAME, MAX_TITLE, PROFILE_LIMITS } from "./rules";

const people = new URL("../../../../server/src/modules/people/", import.meta.url);
const validation = readFileSync(new URL("validation.ts", people), "utf8");
const handlers = readFileSync(new URL("handlers.ts", people), "utf8");

describe("People rules follow the server", () => {
  it("uses the limits of validation.ts", () => {
    expect(validation).toContain(`const MAX_NAME = ${MAX_NAME};`);
    expect(validation).toContain(`const MAX_EMAIL = ${MAX_EMAIL};`);
    expect(validation).toContain(`validateText(update.title, ${MAX_TITLE}, "invalid_title")`);
    expect(validation).toContain(`Buffer.byteLength(trimmed) > ${MAX_GROUP_NAME}`);
  });

  it("limits each profile field as validateUpdate does", () => {
    for (const [field, { max, code }] of Object.entries(PROFILE_LIMITS)) {
      expect(validation, field).toMatch(new RegExp(`validateText\\(update\\.\\w+, ${max}, "${code}"\\)`));
    }
  });

  it("limits a group description as validateDescription does", () => {
    expect(handlers).toContain(`[...description].length > ${MAX_GROUP_DESCRIPTION}`);
  });
});
