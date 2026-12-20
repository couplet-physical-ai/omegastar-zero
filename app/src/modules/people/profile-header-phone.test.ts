// @vitest-environment happy-dom
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

// people.css as the browser gets it; happy-dom applies media queries but lays nothing out. Vitest runs in `app/`.
// In the shared Copper at 390 px, a long name then ends in an ellipsis before "Back to directory".
const CSS = readFileSync("src/modules/people/people.css", "utf8");

function header(width: number): void {
  (window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height: 800 });
  document.head.innerHTML = `<style>${CSS}</style>`;
  document.body.innerHTML = `<section class="people-module"><header class="ui-page-header"><div><h1 class="ui-page-header__title"><span class="people-crumbs"><span>A very long person name</span></span></h1></div></header></section>`;
}

const style = (selector: string) => getComputedStyle(document.querySelector(selector) as Element);

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

describe("the profile header on a phone", () => {
  it("keeps a long name within the space beside the button", () => {
    header(390);
    expect(style(".ui-page-header__title").maxWidth).toBe("100%");
    expect(style(".people-crumbs").maxWidth).toBe("100%");
  });
});
