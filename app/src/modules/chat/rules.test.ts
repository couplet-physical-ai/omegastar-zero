import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { CHAT_WRITE, MAX_PRONOUNS, MAX_STATUS_TEXT, MAX_TIMEZONE } from "./rules";

const read = (path: string) => readFileSync(new URL(`../../../../crates/${path}`, import.meta.url), "utf8");

describe("Chat rules follow the server", () => {
  it("asks for the permission the proxy checks before any write", () => {
    expect(read("omz-chat/src/routes.rs")).toContain(`_ => "${CHAT_WRITE}",`);
  });

  it("keeps Edit profile within what People takes", () => {
    const people = read("omz-people/src/validation.rs");
    expect(people).toContain(`validate_text(pronouns, ${MAX_PRONOUNS}, "invalid_pronouns")`);
    expect(people).toContain(`validate_text(timezone, ${MAX_TIMEZONE}, "invalid_timezone")`);
    const status = /validate_text\(status, (\d+), "invalid_status_text"\)/.exec(people);
    expect(Number(status?.[1])).toBeGreaterThanOrEqual(MAX_STATUS_TEXT);
  });
});
