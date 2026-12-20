import { readFileSync } from "node:fs";

import postcss, { type Rule } from "postcss";
import { describe, expect, it } from "vitest";

// Sign-in, setup and the iPhone app's connect form scroll under the status bar. With the keyboard up the system
// scrolls the visible part of the page, so the strip under the clock follows it, as the phone shell does.
// Vitest runs in `app/`.
const CSS = postcss.parse(readFileSync("src/styles.css", "utf8"));

function declarations(selector: string): Record<string, string> {
  const found: Record<string, string> = {};
  CSS.walkRules((rule: Rule) => {
    if (rule.parent?.type === "root" && rule.selectors.includes(selector)) rule.walkDecls((decl) => void (found[decl.prop] = decl.value));
  });
  return found;
}

describe("the status bar strip on sign-in and setup", () => {
  it("is as tall as the top safe area and sits at the top of the visible part", () => {
    const strip = declarations(".moment::before");
    expect(strip["position"]).toBe("fixed");
    expect(strip["height"]).toBe("env(safe-area-inset-top)");
    expect(strip["top"]).toBe("var(--vv-top, 0px)");
  });

  it("keeps the setup page's own padding below the top safe area on a phone", () => {
    let padding = "";
    CSS.walkAtRules("media", (media) => {
      media.walkRules(".wizard", (rule) => rule.walkDecls("padding", (decl) => void (padding = decl.value)));
    });
    expect(padding).toContain("env(safe-area-inset-top)");
  });
});
