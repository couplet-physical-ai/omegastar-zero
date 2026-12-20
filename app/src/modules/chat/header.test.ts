import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("chat.css", import.meta.url), "utf8");

/** The declarations of the first top-level rule whose selector list is exactly `selector`. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match?.[1]) throw new Error(`no rule for ${selector}`);
  return match[1];
}

describe("conversation header", () => {
  it("lets the title shrink so a long name never runs under the member count", () => {
    expect(rule(".chat-head-title")).toMatch(/flex: 1 1 auto;/);
    expect(rule(".chat-head-title")).toMatch(/min-width: 0;/);
    expect(rule(".chat-head-title h2")).toMatch(/min-width: 0;/);
    expect(rule(".chat-head-title h2")).toMatch(/white-space: nowrap;/);
  });

  it("ends a long channel name in an ellipsis", () => {
    expect(rule(".chat-head-name,\n.chat-head-person")).toMatch(/overflow: hidden;/);
    expect(rule(".chat-head-name")).toMatch(/text-overflow: ellipsis;/);
  });

  it("keeps the actions with the member count at full width", () => {
    expect(rule(".chat-head-actions")).toMatch(/flex: none;/);
  });
});
