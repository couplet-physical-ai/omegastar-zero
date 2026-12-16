// @vitest-environment jsdom
// Static first paint ships only rules static DOM can use: no rule in live.css (loaded with the editor chunk) may match
// anything DocStatic renders, and no class DocStatic renders may be styled only there.
import "../testing/setup";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import postcss from "postcss";
import type { DocHighlight, DocServices, PageWidth } from "../types";

vi.mock("mermaid", () => ({ default: { initialize: () => {}, render: async () => ({ svg: "<svg></svg>" }) } }));

const STYLES = resolve(process.cwd(), "src/modules/docs/editor/styles");
const FIXTURES = resolve(process.cwd(), "../contract/docs/schema/fixtures");
const STATIC_CSS = ["doc.css", "tables.css", "inline.css", "blocks.css", "media.css"];
const LIVE_CSS = ["live.css"];
const WIDTHS: PageWidth[] = ["narrow", "wide", "full"];
/** Pseudo-classes that select by structure: kept. Every other pseudo (state, element) is dropped, which only widens a match. */
const STRUCTURAL = new Set(["is", "where", "not", "has", "first-child", "last-child", "only-child", "nth-child", "nth-last-child", "first-of-type", "last-of-type", "nth-of-type", "empty", "scope"]);

const preview = { title: "A page", description: "About it", site: "Example", image: "https://example.com/i.png", imageWidth: 1200, imageHeight: 630, favicon: "https://example.com/f.ico" };
const RICH = {
  resolvePage: async () => ({ title: "Docs launch plan", space: "ENG", icon: null }),
  fileUrl: () => "https://files.example/x.png",
  childPages: async () => [{ id: "c1", title: "Child", icon: null, children: [{ id: "c2", title: "Grandchild", icon: null, children: [] }] }],
  getPage: async () => ({ title: "Included", doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "inc" }] }] } }),
  unfurl: async () => preview,
} as unknown as DocServices;
const LOCKED = { resolvePage: async () => ({ noAccess: true }), getPage: async () => ({ noAccess: true }), requestAccess: () => {} } as unknown as DocServices;
const SERVICES: (DocServices | undefined)[] = [undefined, RICH, LOCKED];

function fixtures(): { name: string; doc: unknown }[] {
  return readdirSync(FIXTURES)
    .filter((f) => f.endsWith(".json"))
    .map((f) => ({ name: f, doc: JSON.parse(readFileSync(resolve(FIXTURES, f), "utf8")) }));
}

/** Comment highlights on the first two text paragraphs: plain, and active + resolved. */
function highlights(doc: unknown): DocHighlight[] {
  const blocks = ((doc as { content?: { type: string; attrs?: { blockId?: string } }[] }).content ?? []).filter((b) => b.type === "paragraph" && b.attrs?.blockId);
  return blocks.slice(0, 2).map((b, i) => ({ blockId: b.attrs!.blockId!, from: 0, to: 3, threadId: `t${i}`, resolved: i === 1 }));
}

type Static = typeof import("../DocStatic").DocStatic;
async function paint(DocStatic: Static, doc: unknown, width: PageWidth, services: DocServices | undefined): Promise<string> {
  const hs = highlights(doc);
  const r = render(<DocStatic doc={doc} width={width} services={services} highlights={hs} activeThread="t1" />);
  await act(async () => {
    await vi.dynamicImportSettled();
    await new Promise((done) => setTimeout(done, 20));
  });
  const html = r.container.innerHTML;
  cleanup();
  return html;
}

/** Every fixture × width × services, as one detached tree per paint; fresh modules per services (views cache by id). */
let roots: Element[] = [];
beforeAll(async () => {
  const out: Element[] = [];
  for (const s of SERVICES) {
    vi.resetModules();
    const { DocStatic } = await import("../DocStatic");
    for (const { doc } of fixtures()) for (const width of WIDTHS) out.push(tree(await paint(DocStatic, doc, width, s)));
  }
  roots = out;
});
afterAll(() => cleanup());

function tree(html: string): Element {
  const box = document.createElement("div");
  box.innerHTML = html;
  return box;
}

type Sel = { file: string; sel: string };
function selectors(files: string[]): Sel[] {
  const out: Sel[] = [];
  for (const file of files) {
    postcss.parse(readFileSync(resolve(STYLES, file), "utf8")).walkRules((rule) => {
      for (const sel of rule.selectors) out.push({ file, sel });
    });
  }
  return out;
}

/** The selector with non-structural pseudos and `:root[...]` theme switches dropped, so jsdom matches a superset. */
function matchable(sel: string): string {
  const s = sel
    .replace(/:root(\[[^\]]*\])*/g, "")
    .replace(/::?([\w-]+)(\((?:[^()]|\([^()]*\))*\))?/g, (m, name: string) => (m.startsWith("::") || !STRUCTURAL.has(name) ? "" : m))
    .trim();
  return s === "" || /[>+~]$/.test(s) ? `${s} *`.trim() : s;
}

const hits = (sel: string) => roots.some((r) => r.matches(sel) || r.querySelector(sel) !== null);
const classesOf = (sel: string) => [...sel.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((m) => m[1]);

describe("live-only CSS stays out of static first paint", () => {
  it("renders the fixtures (sanity: the static DOM is there to match against)", () => {
    expect(roots.length).toBe(fixtures().length * WIDTHS.length * SERVICES.length);
    expect(roots.some((r) => r.querySelector(".os-doc .os-doc-body .os-comment.is-active"))).toBe(true);
    expect(roots.some((r) => r.querySelector(".os-pagelink.is-locked"))).toBe(true);
  });

  it("no rule in a live-only file matches an element DocStatic renders", () => {
    const bad = selectors(LIVE_CSS).filter(({ sel }) => hits(matchable(sel)));
    expect(bad.map(({ file, sel }) => `${file}: ${sel}`)).toEqual([]);
  });

  it("no class DocStatic renders is styled only in a live-only file", () => {
    const used = new Set(roots.flatMap((r) => [...r.querySelectorAll("[class]")].flatMap((el) => [...el.classList])));
    const inStatic = new Set(selectors(STATIC_CSS).flatMap(({ sel }) => classesOf(sel)));
    const liveOnly = selectors(LIVE_CSS).flatMap(({ file, sel }) => classesOf(sel).filter((c) => used.has(c!) && !inStatic.has(c)).map((c) => `${file}: .${c} (${sel})`));
    expect(liveOnly).toEqual([]);
  });

  it("static CSS never imports a live-only file", () => {
    for (const f of STATIC_CSS) for (const live of LIVE_CSS) expect(readFileSync(resolve(STYLES, f), "utf8")).not.toContain(live);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
