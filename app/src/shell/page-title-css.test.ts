import { readFileSync } from "node:fs";

import postcss from "postcss";
import { describe, expect, it } from "vitest";

// The shared page header's title has one size in every module. A page wrapper's own h1 rule must leave it alone,
// or the modules inside `.page` show a bigger title than the rest. Vitest runs in `app/`.
const CSS = postcss.parse(readFileSync("src/styles.css", "utf8"));

describe("the page title", () => {
  it("keeps the shared header's size inside a page wrapper", () => {
    const pageH1: string[] = [];
    CSS.walkRules((rule) => {
      for (const selector of rule.selectors) if (/\.page h1\b/.test(selector)) pageH1.push(selector);
    });
    expect(pageH1).toEqual([".page h1:where(:not(.ui-page-header__title))"]);
  });
});
