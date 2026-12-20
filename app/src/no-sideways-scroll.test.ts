import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import postcss, { type Rule } from "postcss";
import { describe, expect, it } from "vitest";

import allowlist from "./ui/sideways-allowlist.json";

// No horizontal scrollbars: code, commands, tables, tab strips and toolbars wrap or fit.
// Only the components named in ui/sideways-allowlist.json scroll sideways: their content is truly two-dimensional.
// The browser check checks/sideways.js carries a copy of the same list.
// `zoomedOnly` rules pan only after the person zooms in. Their CSS may say overflow-x auto.
// At default zoom they fit, and the browser check does not allow them. Vitest runs in `app/`.

const ALLOWED = new Set([...allowlist.allow, ...allowlist.zoomedOnly].map((entry) => entry.selector));

const SCROLLS = /^(auto|scroll)$/;
const KEEPS_LINES = /^(pre|nowrap)$/;

interface Problem {
  file: string;
  selector: string;
  why: "keeps lines whole and scrolls sideways" | "scrolls sideways and is not on the allowlist";
}

/** The sideways-scroll problems in one stylesheet. */
function sidewaysProblems(file: string, css: string): Problem[] {
  const problems: Problem[] = [];
  postcss.parse(css, { from: file }).walkRules((rule: Rule) => {
    let x = "";
    let shorthand = "";
    let whiteSpace = "";
    rule.each((node) => {
      if (node.type !== "decl") return;
      const value = node.value.replace(/\s*!important$/, "").trim();
      if (node.prop === "overflow-x") x = value;
      if (node.prop === "overflow") shorthand = value;
      if (node.prop === "white-space") whiteSpace = value;
    });
    const [first = "", second] = shorthand.split(/\s+/);
    // `overflow: auto` is a vertical scroller (fine while its lines wrap); `overflow: auto hidden` names x first.
    const explicitX = x || (second ? first : "");
    const anyX = explicitX || first;
    if (SCROLLS.test(anyX) && KEEPS_LINES.test(whiteSpace)) {
      problems.push({ file, selector: rule.selector, why: "keeps lines whole and scrolls sideways" });
    }
    if (SCROLLS.test(explicitX) && !rule.selectors.every((selector) => ALLOWED.has(selector))) {
      problems.push({ file, selector: rule.selector, why: "scrolls sideways and is not on the allowlist" });
    }
  });
  return problems;
}

const stylesheets = (readdirSync("src", { recursive: true }) as string[])
  .filter((path) => path.endsWith(".css"))
  .map((path) => join("src", path))
  .toSorted();

describe("no sideways scrolling", () => {
  it("finds the app's stylesheets", () => {
    expect(stylesheets.length).toBeGreaterThan(20);
  });

  it("has no stylesheet that scrolls sideways outside the allowlist", () => {
    const problems = stylesheets.flatMap((file) => sidewaysProblems(file, readFileSync(file, "utf8")));
    expect(problems).toEqual([]);
  });

  it("has no inline style that scrolls sideways", () => {
    const sources = (readdirSync("src", { recursive: true }) as string[])
      .filter((path) => path.endsWith(".tsx") && !path.endsWith(".test.tsx"))
      .map((path) => join("src", path));
    const hits = sources.filter((file) => /overflowX:\s*["'](auto|scroll)["']/.test(readFileSync(file, "utf8")));
    expect(hits).toEqual([]);
  });

  it("wraps a Docs code block even when its stored wrap setting is off", () => {
    // views/blocks.tsx sets white-space inline from the block's stored `wrap`; the stylesheet overrides it.
    let whiteSpace = "";
    postcss.parse(readFileSync("src/modules/docs/editor/styles/blocks.css", "utf8")).walkRules(".os-doc-body .os-code pre code", (rule) => {
      rule.walkDecls("white-space", (decl) => {
        if (decl.important) whiteSpace = decl.value;
      });
    });
    expect(whiteSpace).toBe("pre-wrap");
  });

  it("keeps the allowlist short, named and explained", () => {
    expect(allowlist.allow.length + allowlist.zoomedOnly.length).toBeLessThanOrEqual(4);
    for (const entry of [...allowlist.allow, ...allowlist.zoomedOnly]) {
      expect(entry.name.length).toBeGreaterThan(0);
      expect(entry.reason.length).toBeGreaterThan(0);
      expect(entry.selector.length).toBeGreaterThan(0);
    }
    expect(ALLOWED.size).toBe(allowlist.allow.length + allowlist.zoomedOnly.length);
  });

  it("catches a code block that keeps its lines whole and scrolls sideways", () => {
    const css = ".connections-examples pre { overflow-x: auto; white-space: pre; }";
    expect(sidewaysProblems("example.css", css).map((problem) => problem.why)).toEqual([
      "keeps lines whole and scrolls sideways",
      "scrolls sideways and is not on the allowlist",
    ]);
  });

  it("catches the shorthand forms and lets a wrapped vertical scroller through", () => {
    expect(sidewaysProblems("a.css", ".log { overflow: auto; white-space: nowrap; }")).toHaveLength(1);
    expect(sidewaysProblems("b.css", ".strip { overflow: scroll hidden; }")).toHaveLength(1);
    expect(sidewaysProblems("c.css", ".list { overflow: auto; white-space: pre-wrap; }")).toEqual([]);
    expect(sidewaysProblems("d.css", ".list { overflow-y: auto; overflow-x: hidden; }")).toEqual([]);
    expect(sidewaysProblems("e.css", ".people-org-chart { overflow-x: auto; }")).toEqual([]);
  });
});
