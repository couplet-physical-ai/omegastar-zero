// @vitest-environment happy-dom
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

// people.css as the browser gets it. happy-dom applies media queries but lays nothing out, so this checks the rules
// a phone gets; headless Chromium at 390 px showed every row inside the chart with them. Vitest runs in `app/`.
const CSS = readFileSync("src/modules/people/people.css", "utf8");

function chart(width: number): HTMLElement {
  (window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height: 800 });
  document.head.innerHTML = `<style>${CSS}</style>`;
  document.body.innerHTML = `
    <div class="people-org-chart"><ul class="people-org-roots"><li class="people-org-branch"><details open><summary>A</summary>
      <a class="people-org-profile-link" href="#">View profile</a>
      <ul class="people-org-children"><li class="people-org-branch"><details><summary>B</summary></details></li></ul>
    </details></li></ul></div>`;
  return document.body;
}

const style = (selector: string) => getComputedStyle(document.querySelector(selector) as Element);
/// A length in pixels: happy-dom writes a zero length as `0`.
const px = (value: string) => (value === "0" ? "0px" : value);

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

describe("the org chart on a phone", () => {
  it("keeps every row in the page's width instead of scrolling sideways", () => {
    chart(390);
    expect(style(".people-org-chart").overflowX).toBe("visible");
    expect(px(style(".people-org-roots").minWidth)).toBe("0px");
    expect(px(style(".people-org-branch").minWidth)).toBe("0px");
    expect(style(".people-org-children").marginLeft).toBe("12px");
    expect(style(".people-org-children > .people-org-branch").paddingLeft).toBe("12px");
  });

  it("leaves the desktop chart as it was", () => {
    chart(1280);
    expect(style(".people-org-chart").overflowX).toBe("auto");
    expect(style(".people-org-roots").minWidth).toBe("max-content");
    expect(style(".people-org-branch").minWidth).toBe("260px");
    expect(style(".people-org-children").marginLeft).toBe("22px");
  });
});
