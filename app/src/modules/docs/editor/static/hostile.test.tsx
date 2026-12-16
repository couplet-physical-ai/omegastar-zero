// @vitest-environment jsdom
// A peer with edit access writes raw Yjs attrs that nobody validated. DocStatic, its print path and a version preview
// (DocDiff) must paint no injected CSS, fetch no third party, place nothing over the page and never crash.
import "../testing/setup";
import { Component, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { DocStatic, staticOutline } from "../DocStatic";
import { DocDiff } from "../diff/DocDiff";
import { MAX_DEPTH, TOO_DEEP_TEXT, UNKNOWN_TEXT, type JNode } from "./render";
import { MAX_COLUMNS } from "../tableDom";
import { fetches, injectionDoc, LEAK, LOOKUP_KEYS, lookupDoc, positioned, thirdParty, wrongTypesDoc } from "./hostile";
import printCss from "../styles/print.css?raw";
import type { DocServices } from "../types";

vi.mock("mermaid", () => ({ default: { initialize: () => {}, render: async () => ({ svg: "<svg></svg>" }) } }));

const services = {
  unfurl: async () => null,
  fileUrl: (ref: { src?: string | null }) => (ref.src ? `/proxy?u=${encodeURIComponent(ref.src)}` : null),
  resolvePage: async () => ({ noAccess: true }),
} as unknown as DocServices;

class Boundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: Error) {
    return { error: e.message };
  }
  render() {
    return this.state.error ? <p data-crashed="">{this.state.error}</p> : this.props.children;
  }
}

const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));
const crashed = (root: Element) => root.querySelector("[data-crashed]")?.textContent ?? null;

function expectClean(root: Element) {
  expect(crashed(root)).toBeNull();
  expect(thirdParty(fetches(root))).toEqual([]);
  expect(positioned(root)).toEqual([]);
  expect(root.innerHTML).not.toMatch(/evil\.example|position|os-doc--full|onmouseover/);
}

afterEach(cleanup);

function nest(depth: number, text = "deep") {
  let n: JNode = { type: "paragraph", content: [{ type: "text", text }] };
  for (let i = 0; i < depth; i += 1) n = { type: "blockquote", content: [n] };
  return { type: "doc", content: [n] };
}

describe("DocStatic with hostile attrs", () => {
  it("paints no injected style: alignment only from the enum, widths only as numbers", async () => {
    const r = render(<Boundary><DocStatic doc={injectionDoc()} width="narrow" services={services} /></Boundary>);
    await flush();
    expectClean(r.container);
    const ps = r.container.querySelectorAll("p");
    expect(ps[0]!.getAttribute("style")).toBeNull();
    expect([...ps].find((p) => p.textContent === "control")?.getAttribute("style")).toBe("text-align: center;");
    const cols = r.container.querySelectorAll("[data-type=column]");
    expect([cols[0]!.getAttribute("style"), cols[1]!.getAttribute("style")]).toEqual([null, "flex: 50 1 0%;"]);
    expect(r.container.querySelector("pre code")?.getAttribute("class") ?? null).toBeNull();
  });

  it("wrong-typed attrs never crash the page", async () => {
    const r = render(<Boundary><DocStatic doc={wrongTypesDoc()} width="narrow" services={services} /></Boundary>);
    await flush();
    expectClean(r.container);
    expect(r.container.textContent).toContain("panel2");
    expect(r.container.querySelector("h1")?.hasAttribute("id")).toBe(false);
    expect(() => staticOutline(wrongTypesDoc() as JNode)).not.toThrow();
  });

  it("node and mark types named like JS built-ins are unknown, not Object's members", () => {
    for (const t of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const doc = { type: "doc", content: [{ type: t, attrs: { blockId: "x1aaaaaaaa" } }, { type: "paragraph", content: [{ type: "text", text: "SECRET", marks: [{ type: t }] }] }] };
      const r = render(<Boundary><DocStatic doc={doc} width="narrow" /></Boundary>);
      expect(crashed(r.container), t).toBeNull();
      expect(r.container.textContent, t).toBe(`${UNKNOWN_TEXT}SECRET`);
      r.unmount();
    }
  });

  it("lookup-key attrs set to Object.prototype member names never reach a prototype", async () => {
    for (const v of LOOKUP_KEYS) {
      const r = render(<Boundary><DocStatic doc={lookupDoc(v)} width="narrow" services={services} /></Boundary>);
      await flush();
      expect(crashed(r.container), v).toBeNull();
      expect(r.container.innerHTML, v).not.toMatch(LEAK);
      expect(r.container.textContent, v).toContain("marked");
      r.unmount();
    }
  });

  it("bounds a table's columns whatever colspan says", () => {
    const table = (spans: unknown[]) => ({ type: "doc", content: [{ type: "table", content: [{ type: "tableRow", content: spans.map((colspan) => ({ type: "tableCell", attrs: { colspan }, content: [{ type: "paragraph" }] })) }] }] });
    const r = render(<Boundary><DocStatic doc={table([200000])} width="narrow" /></Boundary>);
    expect(r.container.querySelectorAll("col")).toHaveLength(MAX_COLUMNS);
    expect(r.container.querySelector("td")?.getAttribute("colspan")).toBe("1000");
    r.unmount();
    const wide = render(<Boundary><DocStatic doc={table([1000, 1000, 1000])} width="narrow" /></Boundary>);
    expect(crashed(wide.container)).toBeNull();
    expect(wide.container.querySelectorAll("col")).toHaveLength(MAX_COLUMNS);
  });

  it("stops at MAX_DEPTH instead of overflowing the stack", () => {
    const ok = render(<Boundary><DocStatic doc={nest(MAX_DEPTH)} width="narrow" /></Boundary>);
    expect(ok.container.textContent).toBe("deep");
    ok.unmount();
    const r = render(<Boundary><DocStatic doc={nest(20000)} width="narrow" /></Boundary>);
    expect(crashed(r.container)).toBeNull();
    expect(r.container.textContent).toBe(TOO_DEEP_TEXT);
    expect(r.container.querySelectorAll("blockquote")).toHaveLength(MAX_DEPTH + 1);
  });
});

describe("print and version preview with hostile attrs", () => {
  it("print: the same DOM plus a same-origin print stylesheet without url() or positioning", async () => {
    const r = render(<Boundary><DocStatic doc={injectionDoc()} width="narrow" services={services} /></Boundary>);
    await flush();
    expectClean(r.container);
    expect(document.head.querySelector("link[media=print]")).not.toBeNull();
    expect(thirdParty(fetches(document.head))).toEqual([]);
    expect(printCss).not.toMatch(/url\(|@import|position\s*:\s*(fixed|absolute)/i);
  });

  it("DocDiff paints no injected style either way round and never crashes", async () => {
    const clean = { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "p1aaaaaaaa" }, content: [{ type: "text", text: "aligned" }] }] };
    for (const [before, after] of [[clean, injectionDoc()], [injectionDoc(), clean], [wrongTypesDoc(), injectionDoc()]]) {
      const r = render(<Boundary><DocDiff before={before} after={after} width="narrow" services={services} changesOnly={false} /></Boundary>);
      await flush();
      expectClean(r.container);
      r.unmount();
    }
  });

  it("DocDiff of 20000-deep nesting paints the too-deep placeholder instead of overflowing the stack", () => {
    const r = render(<Boundary><DocDiff before={nest(20000)} after={nest(20000, "deeper")} width="narrow" changesOnly={false} summary={false} /></Boundary>);
    expect(crashed(r.container)).toBeNull();
    expect(r.container.textContent).toBe(TOO_DEEP_TEXT);
  });
});
