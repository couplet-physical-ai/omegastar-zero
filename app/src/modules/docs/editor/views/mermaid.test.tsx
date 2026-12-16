// @vitest-environment jsdom
// Diagrams from a doc never navigate the app and never fetch: real mermaid in jsdom, rendered through the view.
import "../testing/setup";
import { describe, expect, it } from "vitest";
import { render, waitFor } from "@testing-library/react";
import Mermaid from "./mermaid";
import { inertSvg } from "./mermaidSvg";

// jsdom has no SVG layout: give every element a box so mermaid can lay out.
const proto = (window as unknown as { SVGElement: { prototype: Record<string, unknown> } }).SVGElement.prototype;
proto.getBBox = () => ({ x: 0, y: 0, width: 50, height: 20 });
proto.getComputedTextLength = () => 50;

async function diagram(source: string): Promise<Element> {
  const r = render(<Mermaid source={source} />);
  return waitFor(() => r.container.querySelector(".os-mermaid svg") ?? Promise.reject(new Error("not rendered")), { timeout: 20_000 });
}

describe("mermaid view", () => {
  it("drops click links and the directive's themeCSS and themeVariables", async () => {
    const svg = await diagram(
      [
        '%%{init: {"themeCSS": ".nodeLabel{position:fixed;background-image:url(https://evil.example/a)} rect{mask-image:url(https://evil.example/b)}", "themeVariables": {"primaryColor": "url(https://evil.example/c)"}, "fontFamily": "x;background:url(https://evil.example/d)"}}%%',
        "flowchart LR",
        "  A --> B --> C",
        '  click A href "https://evil.example/login"',
        '  click B href "//evil.example/proto-rel" _blank',
      ].join("\n"),
    );
    expect(svg.outerHTML).not.toContain("evil.example");
    expect(svg.querySelector("style")?.textContent).not.toContain("position:fixed");
    expect(svg.querySelector("a, [href]:not([href^='#'])")).toBeNull();
    expect(svg.querySelectorAll("g.node").length).toBeGreaterThanOrEqual(3);
  });
});

describe("inertSvg", () => {
  it("keeps local references and strips every way a style or attribute could fetch", () => {
    const out = inertSvg(
      [
        '<svg id="m"><style>@import url(https://e.example/i.css);#m .a{fill:url(#m-grad)}#m .b{background:url( "https://e.example/x" )}',
        "#m .c{background-image:image-set('https://e.example/y' 1x)}</style>",
        '<a href="https://e.example/l" transform="translate(1, 2)"><g class="node"><rect style="fill:url(//e.example/z)" marker-end="url(#m-end)"/></g></a>',
        '<image href="https://e.example/p.png"/><use href="#m-end"/><rect fill="url(https://e.example/q#p)"/></svg>',
      ].join(""),
    );
    expect(out).not.toContain("e.example");
    expect(out).toContain("url(#m-grad)");
    expect(out).toContain('marker-end="url(#m-end)"');
    expect(out).toContain('href="#m-end"');
    expect(out).toContain('<g transform="translate(1, 2)"><g class="node">');
  });
});
