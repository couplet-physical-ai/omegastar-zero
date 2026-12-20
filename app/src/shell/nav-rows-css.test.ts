import { readFileSync } from "node:fs";

import postcss from "postcss";
import { describe, expect, it } from "vitest";

// A fold's row (More, or a group such as Procurement) is a button styled as a page link.
// Its `font: inherit` drops the link's size and weight, so each fold rule has to set them again after it,
// or the group reads lighter than the links beside it.
// happy-dom ignores `font: inherit` in computed styles, so this reads the rules. Vitest runs in `app/`.
const CSS = postcss.parse(readFileSync("src/shell/shell-nav.css", "utf8"));

/** The properties a rule sets after its `font: inherit`, or null when it has none. */
function afterFontReset(selector: string): string[] | null {
  let after: string[] | null = null;
  CSS.walkRules((rule) => {
    if (rule.selector !== selector) return;
    rule.walkDecls((decl) => {
      if (decl.prop === "font" && decl.value === "inherit") after = [];
      else after?.push(decl.prop);
    });
  });
  return after;
}

describe("a fold's row next to the page links", () => {
  it.each([".sidebar__fold > .sidebar__link", ".tabbar-sheet__fold > .tabbar-sheet__link"])("%s keeps the links' weight", (selector) => {
    expect(afterFontReset(selector)).toEqual(expect.arrayContaining(["font-weight"]));
  });

  it("keeps the sidebar links' size, which they set while the phone's links inherit theirs", () => {
    expect(afterFontReset(".sidebar__fold > .sidebar__link")).toEqual(expect.arrayContaining(["font-size", "font-weight"]));
  });
});

/** The z-index each rule inside the phone media query sets for `selector`. */
function phoneZ(selector: string): string[] {
  const found: string[] = [];
  CSS.walkAtRules("media", (media) => {
    if (!media.params.includes("max-width: 640px")) return;
    media.walkRules((rule) => {
      if (rule.selector !== selector) return;
      rule.walkDecls("z-index", (decl) => {
        found.push(decl.value);
      });
    });
  });
  return found;
}

describe("the phone More list over the page", () => {
  it("lies above the page's sticky header, list over its dimmed backdrop", () => {
    expect(phoneZ(".tabbar-more__backdrop")).toEqual(["calc(var(--z-sticky) + 1)"]);
    expect(phoneZ(".tabbar-more")).toEqual(["calc(var(--z-sticky) + 2)"]);
  });
});
