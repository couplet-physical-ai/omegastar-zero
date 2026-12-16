// @vitest-environment jsdom
// Canonical golden for the server's to_html, and the honesty check: no class or attribute the content
// stylesheets select on may be dropped by canonicalize(). Regenerate: UPDATE_GOLDEN=1 npx vitest run <this file>
import "../testing/setup";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import postcss from "postcss";
import { DocStatic } from "../DocStatic";
import { canonicalize } from "./canonical";
import every from "../../../../../../contract/docs/schema/fixtures/every-node.json";
import { loadEmbedView } from "../views/media";

vi.mock("mermaid", () => ({ default: { initialize: () => {}, render: async () => ({ svg: "" }) } }));

const ROOT = resolve(process.cwd(), "src/modules/docs");
const FILE = resolve(process.cwd(), "../contract/docs/schema/fixtures/every-node.canonical.html");
const CONTENT_CSS = ["doc", "tables", "inline", "blocks", "media", "embed", "print"].map((f) => resolve(ROOT, `editor/styles/${f}.css`));
/** Tokens a content rule may use although canonical form drops them, with the reason. */
const EXEMPT: Record<string, string> = {
  "ProseMirror-separator": "zero-size hack image: removing the element changes no layout",
};
/** Selectors that only match the live editor's states, or chrome canonical form drops (code action buttons). */
const LIVE_ONLY = /\[contenteditable="true"\]|\.ProseMirror-(selectednode|focused|hideselection|gapcursor)|\.is-editor-empty|\[data-readonly|\.os-code-actions\s/;

const toLocaleDate = Date.prototype.toLocaleDateString;
const pinned = vi.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(function (this: Date, _l, o) {
  return toLocaleDate.call(this, "en-US", o);
});
afterAll(() => pinned.mockRestore());

const staticHtml = () => renderToStaticMarkup(<DocStatic doc={every} width="narrow" />);

function tokensOf(html: string): Set<string> {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const out = new Set<string>();
  for (const el of doc.body.querySelectorAll("*")) {
    el.classList.forEach((c) => out.add(`.${c}`));
    for (const a of el.attributes) out.add(`[${a.name.toLowerCase()}]`);
  }
  return out;
}

function selectorTokens(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of CONTENT_CSS) {
    postcss.parse(readFileSync(file, "utf8")).walkRules((rule) => {
      for (const sel of rule.selectors) {
        if (LIVE_ONLY.test(sel)) continue;
        const bare = sel.replace(/"[^"]*"|'[^']*'/g, '""');
        for (const m of bare.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) found.set(`.${m[1]}`, `${file.split("/").pop()}: ${sel}`);
        for (const m of bare.matchAll(/\[\s*([^\s~|^$*=\]]+)/g)) found.set(`[${m[1]!.toLowerCase()}]`, `${file.split("/").pop()}: ${sel}`);
      }
    });
  }
  return found;
}


// Embeds paint a box-only shell until their lazy chunk is in; these compare the full view.
beforeAll(() => loadEmbedView(), 30000);
describe("canonical static HTML", () => {
  it("every-node.canonical.html is canonicalize(<DocStatic>) of the every-node fixture", () => {
    const html = canonicalize(staticHtml());
    if (process.env.UPDATE_GOLDEN) writeFileSync(FILE, html);
    expect(html).toBe(readFileSync(FILE, "utf8"));
  });

  it("drops nothing the content stylesheets select on", () => {
    const html = staticHtml();
    const before = tokensOf(html);
    const after = tokensOf(canonicalize(html));
    const dropped = [...selectorTokens()]
      .filter(([t]) => before.has(t) && !after.has(t) && !EXEMPT[t.replace(/^\.|^\[|\]$/g, "")])
      .map(([t, where]) => `${t} (${where})`);
    expect(dropped).toEqual([]);
  });

  it("is stable: canonical form of canonical form is itself", () => {
    const once = canonicalize(staticHtml());
    expect(canonicalize(once)).toBe(once);
  });
});

describe("emoji without a character", () => {
  const emoji = (char: string | null) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "emoji", attrs: { char, name: null } }] }] });
  it("shows ▫ marked is-empty; a real ▫ emoji is not marked", () => {
    const empty = renderToStaticMarkup(<DocStatic doc={emoji(null)} width="narrow" />);
    const real = renderToStaticMarkup(<DocStatic doc={emoji("▫")} width="narrow" />);
    expect(empty).toMatch(/class="os-emoji is-empty"[^>]*>▫</);
    expect(real).toMatch(/class="os-emoji"[^>]*>▫</);
  });
});
