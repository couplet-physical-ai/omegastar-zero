// @vitest-environment jsdom
// Embed internals load after first paint (views/embed.tsx). Until then EmbedShell paints the box the full view
// paints, for every kind of embed, with no control in it; the box CSS that holds before the chunk is in media.css.
import "../testing/setup";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import postcss from "postcss";
import { EmbedShell, EmbedView, loadEmbedView } from "./media";
import { staticKit, ViewKitContext } from "./kit";
import { viewOf } from "./registry";
import { EMBED_PROVIDERS } from "../embedInfo";
import { EMBED_URLS } from "../dev/embedsDoc";
import type { DocServices } from "../types";
import type { NodeAttrsMap } from "../../schema/types";

const noop = () => {};

type Attrs = NodeAttrsMap["embed"];
const services = { openLink: () => {} } as unknown as DocServices;
const YT = EMBED_URLS[0];
const DOC = EMBED_URLS[3];

/** Every kind of embed: each provider (players and rows), refused and missing URLs, a stored height, unknown ones. */
const CASES: [string, Partial<Attrs>, boolean?][] = [
  ...EMBED_PROVIDERS.map((p, i): [string, Partial<Attrs>] => [p.id, { provider: p.id, url: EMBED_URLS[i] }]),
  ["refused player", { provider: "youtube", url: "javascript:alert(document.domain)" }],
  ["refused row", { provider: "gdocs", url: "file:///etc/passwd" }],
  ["no URL player", { provider: "youtube", url: null }],
  ["no URL row", { provider: "gdocs", url: null }],
  ["stored height player", { provider: "youtube", url: YT, height: 300 }],
  ["stored height row", { provider: "gdocs", url: DOC, height: 300 }],
  ["unknown provider", { provider: "vimeo" as Attrs["provider"], url: YT }],
  ["no provider", { provider: null, url: YT }],
  ["selected", { provider: "youtube", url: YT }, true],
];

const attrsOf = (a: Partial<Attrs>) => ({ blockId: "em1aaaaaaa", provider: null, url: null, height: null, ...a }) as Attrs;
const attrMap = (el: Element) => Object.fromEntries([...el.attributes].map((a) => [a.name, a.value]));

/** Everything that decides an embed's box: the outer element, its children, the frame and what is in flow in it. */
function boxOf(el: Element) {
  const frame = el.querySelector(":scope > .os-embed-frame")!;
  const foot = el.querySelector(":scope > .os-embed-foot");
  const row = frame.querySelector(":scope > .os-embed-row");
  return { outer: attrMap(el), children: [...el.children].map((c) => c.className), frame: attrMap(frame), foot: foot && attrMap(foot), row: row && attrMap(row) };
}

function paint(view: React.ReactNode) {
  const r = render(<ViewKitContext.Provider value={staticKit({ services })}>{view}</ViewKitContext.Provider>);
  const el = r.container.querySelector(".os-embed")!;
  const out = { box: boxOf(el), html: el.outerHTML, controls: el.querySelectorAll("button, a, iframe, img, input, [tabindex]").length };
  r.unmount();
  return out;
}

describe("embed shell = full view's first paint", () => {
  it("paints the same box, class and style for every kind of embed", async () => {
    await loadEmbedView();
    for (const [name, a, selected = false] of CASES) {
      const shell = paint(<EmbedShell attrs={attrsOf(a)} selected={selected} />);
      const full = paint(<EmbedView attrs={attrsOf(a)} selected={selected} />);
      expect(full.html, name).not.toBe(shell.html);
      expect(shell.box, name).toEqual(full.box);
    }
  });

  it("shows no control before the chunk: no button, link, frame, image or focusable element", () => {
    for (const [name, a] of CASES) expect(paint(<EmbedShell attrs={attrsOf(a)} selected={false} />).controls, name).toBe(0);
  });

  it("renders the full view at once when the chunk is in (the live editor's node view takes over without a flash)", async () => {
    await loadEmbedView();
    const View = viewOf("embed")!.View;
    const r = render(<View attrs={attrsOf({ provider: "youtube", url: YT })} selected={false} />);
    expect(r.container.querySelector(".os-embed-poster button.os-embed-play")?.getAttribute("aria-label")).toBe("Load YouTube");
    expect(r.container.querySelector(".os-embed-foot a")?.textContent).toBe("Open ");
    r.unmount();
  });
});

const STYLES = resolve(process.cwd(), "src/modules/docs/editor/styles");
type Decls = Record<string, Record<string, string>>;

function declsOf(file: string): Decls {
  const out: Decls = {};
  postcss.parse(readFileSync(resolve(STYLES, file), "utf8")).walkRules((rule) => {
    for (const sel of rule.selectors) rule.walkDecls((d) => void ((out[sel] ??= {})[d.prop] = d.value));
  });
  return out;
}

const BOXES = ["os-embed", "os-embed-frame", "os-embed-row", "os-embed-foot"];
/** What embed.css may set on a box element: nothing that changes a height media.css fixes (the foot's is in em). */
const SAFE: Record<string, string[]> = {
  "os-embed-row": ["display", "align-items", "justify-content", "gap", "color", "font-size", "padding"],
  "os-embed-foot": ["display", "align-items", "justify-content", "gap", "color"],
};
const subjectBoxes = (sel: string) => BOXES.filter((c) => new RegExp(`\\.${c}(?![\\w-])`).test(sel.trim().split(/\s*[>+~]\s*|\s+/).pop()!));
const blockZero = (v: string) => v.split(/\s+/)[0] === "0" && (v.split(/\s+/)[2] ?? "0") === "0";
const unsafe = (box: string, prop: string, value: string) => !SAFE[box]?.includes(prop) || (prop === "padding" && !blockZero(value));

describe("embed box CSS", () => {
  it("media.css (first paint) fixes each box's height; what sits in a ratio frame is out of flow", () => {
    const m = declsOf("media.css");
    const e = declsOf("embed.css");
    expect(m[".os-embed-frame"]).toMatchObject({ position: "relative", height: "0", overflow: "hidden" });
    expect(m[".os-embed.is-row .os-embed-frame"]).toEqual({ height: "auto" });
    expect(m[".os-embed-row"]).toEqual({ height: "64px" });
    expect(m[".os-embed-foot"]).toMatchObject({ height: "1.4em", "margin-top": "0.35em", "font-size": "0.8em" });
    expect([e[".os-embed-poster"]!.position, e[".os-embed-frame iframe"]!.position]).toEqual(["absolute", "absolute"]);
  });

  it("embed.css (the chunk) changes no box metric of .os-embed, its frame, row or foot", () => {
    const bad = Object.entries(declsOf("embed.css")).flatMap(([sel, d]) =>
      subjectBoxes(sel).flatMap((box) => Object.entries(d).filter(([p, v]) => unsafe(box, p, v)).map(([p]) => `${sel} { ${p} }`)),
    );
    expect(bad).toEqual([]);
  });
});

const embed = (i: number, a: Partial<Attrs>) => ({ type: "embed", attrs: { ...attrsOf(a), blockId: `emp${i}aaaaaa` } });

/** Every provider, plus the refused, empty and sized cases, as one page. */
function page() {
  return { type: "doc", content: CASES.map(([, a], i) => embed(i, a)) };
}

const boxes = (root: Element) => [...root.querySelectorAll(".os-embed")].map(boxOf);

describe("a page with embeds", () => {
  it("paints the same boxes before the chunk arrives and after, in the same block elements", async () => {
    vi.resetModules();
    let open = noop;
    const gate = new Promise<void>((r) => (open = r));
    vi.doMock("./embed", async (original) => (await gate, original()));
    const { DocStatic } = await import("../DocStatic");
    const fresh = await import("./media");
    const r = render(<DocStatic doc={page()} width="narrow" services={services} />);
    const blocks = [...r.container.querySelectorAll(".node-embed")];
    const before = boxes(r.container);
    expect([r.container.querySelectorAll(".os-embed-poster, .os-embed-play").length, before.length]).toEqual([0, CASES.length]);
    open();
    await act(() => fresh.loadEmbedView());
    expect(r.container.querySelectorAll(".os-embed-poster, .os-embed-row .os-embed-play").length).toBe(CASES.length);
    expect(boxes(r.container)).toEqual(before);
    expect([...r.container.querySelectorAll(".node-embed")].every((el, i) => el === blocks[i])).toBe(true);
    cleanup();
    vi.doUnmock("./embed");
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
