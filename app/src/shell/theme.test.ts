// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { applyTheme, THEME_COLORS } from "./theme";

const colors = () => [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map((meta) => meta.content);

afterEach(() => {
  document.head.innerHTML = "";
  localStorage.clear();
});

describe("the browser's bar colour", () => {
  it("follows a chosen theme and goes back to the system's", () => {
    document.head.innerHTML = `<meta name="theme-color" content="${THEME_COLORS.light}" media="(prefers-color-scheme: light)">
      <meta name="theme-color" content="${THEME_COLORS.dark}" media="(prefers-color-scheme: dark)">`;
    applyTheme("dark");
    expect(colors()).toEqual([THEME_COLORS.dark, THEME_COLORS.dark]);
    applyTheme("light");
    expect(colors()).toEqual([THEME_COLORS.light, THEME_COLORS.light]);
    applyTheme("system");
    expect(colors()).toEqual([THEME_COLORS.light, THEME_COLORS.dark]);
  });
});
