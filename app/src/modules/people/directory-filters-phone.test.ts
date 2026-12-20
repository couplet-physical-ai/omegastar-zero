// @vitest-environment happy-dom
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

// people.css as the browser gets it; happy-dom applies media queries but lays nothing out. Vitest runs in `app/`.
// In the shared Copper at 390 px, "All managers" then shows whole beside Show inactive.
const CSS = readFileSync("src/modules/people/people.css", "utf8");

function filters(width: number): void {
  (window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height: 800 });
  document.head.innerHTML = `<style>${CSS}</style>`;
  document.body.innerHTML = `<div class="people-filter people-filter--person"><span id="word">Manager</span><input></div><label class="people-filter people-filter--switch"><span id="switch-word">Show inactive</span></label>`;
}

const style = (selector: string) => getComputedStyle(document.querySelector(selector) as Element);

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

describe("the directory filters on a phone", () => {
  it("leave the filter's word to screen readers, so the value fits", () => {
    filters(390);
    expect(style("#word").position).toBe("absolute");
    expect(style("#word").clipPath).toBe("inset(50%)");
    expect(style("#switch-word").position).not.toBe("absolute");
  });

  it("keep the word on a desktop", () => {
    filters(1280);
    expect(style("#word").position).not.toBe("absolute");
  });
});

// The rules that size the row on a wider screen, read from the stylesheet as the browser parses it.
function wideRules(width: number): CSSStyleRule[] {
  filters(width);
  const sheet = document.styleSheets[0] as CSSStyleSheet;
  const media = [...sheet.cssRules].filter((rule): rule is CSSMediaRule => rule instanceof CSSMediaRule && rule.conditionText.includes("min-width: 641px"));
  return media.flatMap((rule) => [...rule.cssRules] as CSSStyleRule[]);
}

describe("the directory filters on a desktop", () => {
  it("size each select to its value and let the search take what is left, so the row fits one line at 1280", () => {
    const rules = wideRules(1280);
    const select = rules.find((rule) => rule.selectorText === ".people-filter .ui-select");
    const search = rules.find((rule) => rule.selectorText === ".people-search");
    const filter = rules.find((rule) => rule.selectorText === ".people-filter");
    // engine independent: WebKit (the desktop and iPhone apps) has no field-sizing, so the filters must not stretch
    expect(filter?.style.flexGrow).toBe("0");
    expect(filter?.style.flexShrink).toBe("0");
    expect(select?.style.width).toBe("158px");
    // one fixed width keeps "All departments" whole in every engine and long names on the row
    expect(select?.style.maxWidth).toBe("none");
    // field-sizing clips the value under the caret in Chromium, and WebKit lacks it, so it is not used
    expect(select?.cssText).not.toContain("field-sizing");
    expect(search?.style.flexGrow).toBe("1");
    expect(Number.parseInt(search?.style.flexBasis ?? "", 10)).toBeLessThan(280);
  });

  it("leave the phone's two-column grid alone at 390", () => {
    filters(390);
    document.body.innerHTML = `<div class="people-toolbar"><input class="people-search"><label class="people-filter"><span>Team</span><select class="ui-select"></select></label></div>`;
    expect(style(".people-toolbar").display).toBe("grid");
    expect(style(".people-filter .ui-select").flexGrow).toBe("1");
    expect(style(".people-search").gridColumn).toContain("1 / -1");
  });
});
