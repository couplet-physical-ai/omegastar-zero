import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { checkField } from "../../ui";
import { KEY_MAX, KEY_MIN, projectKey } from "./rules";

const rust = readFileSync(new URL("../../../../crates/omz-tasks/src/api.rs", import.meta.url), "utf8");
const checkKey = (key: string) => checkField("key", key, projectKey, {});

describe("Tasks rules follow the server", () => {
  it("uses the key lengths and checks of api.rs", () => {
    expect(rust).toContain(`const KEYS: RangeInclusive<usize> = ${KEY_MIN}..=${KEY_MAX};`);
    expect(rust).toContain("key.starts_with(|c: char| c.is_ascii_alphabetic())");
    expect(rust).toContain("key.chars().all(|c| c.is_ascii_alphanumeric())");
    expect(rust).toContain(`bad("invalid_name", "name is required")`);
    expect(rust).toContain(`bad("invalid_title", "title is required")`);
    expect(rust).toContain(`bad("invalid_body", "body is required")`);
  });

  it("takes the keys the server takes", () => {
    for (const good of ["OPS", "A1", "ABCDEFGHIJ"]) expect(checkKey(good)).toBeNull();
    for (const wrong of ["A", "1AB", "AB-C", "ABCDEFGHIJK"]) expect(checkKey(wrong)).not.toBeNull();
  });
});
