import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { checkField } from "../../ui";
import { KEY_MAX, KEY_MIN, projectKey } from "./rules";

const api = readFileSync(new URL("../../../../server/src/modules/tasks/api.ts", import.meta.url), "utf8");
const checkKey = (key: string) => checkField("key", key, projectKey, {});
/** The source with its line breaks and indents folded, so a check reads the same however it is wrapped. */
const folded = api.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/,? \)/g, ")");

describe("Tasks rules follow the server", () => {
  it("uses the key lengths and checks of api.ts, and requires a name, a title and a comment as it does", () => {
    expect(api).toContain(`const KEYS_MIN = ${KEY_MIN};`);
    expect(api).toContain(`const KEYS_MAX = ${KEY_MAX};`);
    expect(api).toContain("/^[A-Za-z][A-Za-z0-9]*$/.test(upper)");
    expect(folded).toContain(`OmzError.field("invalid_name", "name", "A name is required")`);
    expect(folded).toContain(`OmzError.field("invalid_title", "title", "A title is required")`);
    expect(folded).toContain(`OmzError.field("invalid_body", "body", "Write a comment")`);
  });

  it("takes the keys the server takes", () => {
    for (const good of ["OPS", "A1", "ABCDEFGHIJ"]) expect(checkKey(good)).toBeNull();
    for (const wrong of ["A", "1AB", "AB-C", "ABCDEFGHIJK"]) expect(checkKey(wrong)).not.toBeNull();
  });
});
