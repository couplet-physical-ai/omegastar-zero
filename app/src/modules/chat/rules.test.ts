import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { CHAT_WRITE, MAX_PRONOUNS, MAX_STATUS_TEXT, MAX_TIMEZONE } from "./rules";

const read = (path: string) => readFileSync(new URL(`../../../../server/src/modules/${path}`, import.meta.url), "utf8");

describe("Chat rules follow the server", () => {
  it("asks for the permission the proxy checks before any write", () => {
    expect(read("chat/routes.ts")).toMatch(new RegExp(`default:\\s+return "${CHAT_WRITE}";`));
  });

  it("keeps Edit profile within what People takes", () => {
    const people = read("people/validation.ts");
    expect(people).toContain(`validateText(update.pronouns, ${MAX_PRONOUNS}, "invalid_pronouns")`);
    expect(people).toContain(`validateText(update.timezone, ${MAX_TIMEZONE}, "invalid_timezone")`);
    const status = /validateText\(update\.status_text, (\d+), "invalid_status_text"\)/.exec(people);
    expect(Number(status?.[1])).toBeGreaterThanOrEqual(MAX_STATUS_TEXT);
  });
});
