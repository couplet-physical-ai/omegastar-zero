// The server's HTML against the editor's canonical golden (`contract/docs/schema/CANONICAL.md`):
// `toHtml(every-node, narrow)` in canonical form equals `every-node.canonical.html` after each server difference.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type Doc, HtmlOpts, Width, fromHtml, toHtml, validate } from "../index.ts";
import * as json from "../json.ts";
import type { Json, JsonObject } from "../json.ts";
import {
  El,
  canonical,
  canonicalRows,
  canonicalize,
  cls,
  extraAttr,
  find,
  findAll,
  firstDifference,
  goldenEl,
  htmlOf,
  parse,
  serialize,
  swapAttr,
  swapEl,
  swapText,
  treeDebug,
} from "./canonical_html/mod.ts";

const contract = (p: string): string =>
  readFileSync(new URL(`../../../../../contract/docs/schema/${p}`, import.meta.url), "utf8");
const FIXTURE = contract("fixtures/every-node.json");
const GOLDEN = contract("fixtures/every-node.canonical.html");
const CANONICAL_MD = contract("CANONICAL.md");
/** The crate's `src/html/DIFFERENCES.md`, ported next to `html/mod.ts`; read when the test needs it. */
const differencesMd = (): string => readFileSync(new URL("../html/DIFFERENCES.md", import.meta.url), "utf8");
const PAGE = "019a8f2e-7c1d-7a3b-9c2e-0123456789ab";

/** CANONICAL.md's "Values the server may differ on" rows: the only allowances there are. */
const ROWS: readonly string[] = [
  "`pageLink` title text",
  "`pageLink` / `include` href",
  "`image`",
  "`file` download",
  "node attrs the view does not show",
  "`linkCard` variant",
  "`childPages`",
  "non-heading block ids",
  "comment highlights",
  "closed `expand` body",
  "task checkbox",
  "`expand` title",
  "inline icons",
  "`include` head title",
  "`include` body",
  "`code` with line numbers",
  "`math` / `diagram` output",
  "`embed` poster title",
  "`embed` player thumbnail",
  "`date` text",
];

/** Applies one allowance, named by its CANONICAL.md row. */
function allow(row: string, edit: () => void): void {
  expect(ROWS.includes(row), `allowance names no CANONICAL.md row: ${row}`).toBe(true);
  edit();
}

const DATA = "node attrs the view does not show";

function extras(el: El, pairs: readonly [string, string][]): void {
  for (const [k, v] of pairs) extraAttr(el, k, v);
}

/** Every row the fixture exercises; anything else that differs fails the comparison. */
function serverToClient(ours: El, golden: El): void {
  pageLink(ours);
  const entity = find(ours, "entityLink view", cls("os-entitylink"));
  allow(DATA, () => {
    extras(entity, [
      ["data-id", "PO-1042"],
      ["data-label", "PO-1042"],
    ]);
  });
  const mention = find(ours, "mention view", cls("os-mention"));
  const ids: [string, string][] = [
    ["data-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789ac"],
    ["data-label", "Ana Ruiz"],
  ];
  allow(DATA, () => extras(mention, ids));
  const checkbox = find(ours, "task checkbox", (e) => e.name === "input");
  allow("task checkbox", () => extraAttr(checkbox, "disabled", ""));
  image(ours, golden);
  file(ours);
  const title = find(ours, "expand title", cls("os-expand-title"));
  const input = goldenEl(golden, cls("os-expand-title"));
  allow("`expand` title", () => {
    swapEl(title, '<span class="os-expand-title">Details</span>', input);
  });
  const children = find(ours, "child pages view", cls("os-children"));
  allow(DATA, () => extraAttr(children, "data-depth", "2"));
  include(ours);
}

/** href `/d/<id>#b-<target>` (client `#pg-<id>`), title "Linked page" (client "…"), target block as `data-*`. */
function pageLink(ours: El): void {
  const view = find(ours, "pageLink view", cls("os-pagelink"));
  allow(DATA, () => {
    extraAttr(view, "data-target-block-id", "h1aaaaaaaa");
  });
  const a = find(view, "pageLink anchor", (e) => e.name === "a");
  const href = [`/d/${PAGE}#b-h1aaaaaaaa`, `#pg-${PAGE}`] as const;
  allow("`pageLink` / `include` href", () => {
    swapAttr(a, "href", href[0], href[1]);
  });
  const title = find(a, "pageLink title", cls("os-pagelink-title"));
  allow("`pageLink` title text", () => {
    swapText(title, "Linked page", "…");
  });
}

/** `<img src>` from the attachment (client: the missing-image box without services); ids and width as `data-*`
 * (the natural size is the `<img>`'s own `width`/`height`). */
function image(ours: El, golden: El): void {
  const figure = find(ours, "image view", cls("os-image"));
  const ids: [string, string][] = [
    ["data-attachment-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789ad"],
    ["data-blob-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789ae"],
    ["data-width", "480"],
  ];
  allow(DATA, () => extras(figure, ids));
  const img = find(figure, "img", (e) => e.name === "img");
  const server = `<img alt="A chart" decoding="async" height="800" loading="lazy" src="${attachment("ad")}" style="aspect-ratio: 1200 / 800" width="1200">`;
  allow("`image`", () => {
    swapEl(img, server, goldenEl(golden, cls("os-image-missing")));
  });
}

/** The download link to the attachment (the client writes it only with a `fileUrl` service); ids, size, mime. */
function file(ours: El): void {
  const view = find(ours, "file view", cls("os-file"));
  const ids: [string, string][] = [
    ["data-attachment-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789af"],
    ["data-blob-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789b0"],
    ["data-mime", "application/pdf"],
    ["data-size", "123456"],
  ];
  allow(DATA, () => extras(view, ids));
  const link = `<a aria-label="Download spec.pdf" class="os-file-action" download="spec.pdf" href="${attachment("af")}"></a>`;
  allow("`file` download", () => {
    const last = view.kids.pop();
    expect(last === undefined ? undefined : last.kind === "El" ? htmlOf(last.el) : treeDebug(last)).toBe(link);
  });
}

/** The head link goes to the page (+ `#b-<target>`; client `#pg-<id>`); page and target as `data-*`. */
function include(ours: El): void {
  const view = find(ours, "include view", cls("os-include"));
  allow(DATA, () => {
    extras(view, [
      ["data-page-id", PAGE],
      ["data-target-block-id", "pn1aaaaaaa"],
    ]);
  });
  const a = find(view, "include link", (e) => e.name === "a");
  const href = [`/d/${PAGE}#b-pn1aaaaaaa`, `#pg-${PAGE}`] as const;
  allow("`pageLink` / `include` href", () => {
    swapAttr(a, "href", href[0], href[1]);
  });
}

function attachment(id: string): string {
  return `/api/v1/docs/attachments/019a8f2e-7c1d-7a3b-9c2e-0123456789${id}/content`;
}

function fixture(): Doc {
  return validate(json.parse(FIXTURE));
}

/** `s.replacen(from, to, 1)`. */
function replacen1(s: string, from: string, to: string): string {
  const at = s.indexOf(from);
  return at < 0 ? s : s.slice(0, at) + to + s.slice(at + from.length);
}

function setPath(v: Json, path: (string | number)[], value: Json): void {
  let cur: Json | undefined = v;
  for (const k of path.slice(0, -1)) {
    cur = typeof k === "number" ? (cur as Json[])[k] : json.get(cur as JsonObject, k);
  }
  const last = path[path.length - 1] as string;
  json.set(cur as JsonObject, last, value);
}

describe("html_golden", () => {
  test("the_port_reproduces_the_golden", () => {
    expect(canonical(GOLDEN), "canonical() of the golden must be the golden itself").toBe(GOLDEN);
  });

  test("allowances_are_exactly_the_canonical_rows_and_differences_md_lists_them", () => {
    expect(canonicalRows(CANONICAL_MD), "CANONICAL.md's server table changed: follow it here").toEqual([...ROWS]);
    const DIFFERENCES_MD = differencesMd();
    for (const row of ROWS) {
      expect(DIFFERENCES_MD.includes(`- ${row}:`), `DIFFERENCES.md has no \`- ${row}:\` entry`).toBe(true);
    }
    const listed = (DIFFERENCES_MD.split("## Server differences")[1] ?? "").split("\n## ")[0];
    const bullets = (listed ?? "")
      .split("\n")
      .map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l))
      .filter((l) => l.startsWith("- ")).length;
    expect(bullets, "DIFFERENCES.md lists exactly CANONICAL.md's rows as server differences").toBe(ROWS.length);
  });

  test("server_html_is_the_canonical_golden_but_for_the_documented_differences", () => {
    const doc = fixture();
    const golden = canonicalize(parse(GOLDEN));
    const ours = canonicalize(parse(toHtml(doc, HtmlOpts.default())));
    serverToClient(ours, golden);
    const a = serialize(ours);
    const b = serialize(golden);
    if (a !== b) throw new Error(firstDifference(a, b));
    const at = Math.max(
      doc.blocks()[1]?.content.findIndex((n) => n.type === "mention") ?? 0,
      0,
    );
    const want = doc.toJson();
    setPath(want, ["content", 1, "content", at, "attrs", "email"], null);
    const back = fromHtml(toHtml(doc, HtmlOpts.default())).toJson();
    expect(json.eq(back, want), "and it still reads back exactly, less the mention's email").toBe(true);
  });

  /** Both embeds with no allowance: the player poster with its foot and the compact row, never an iframe. */
  test("embeds_are_the_clients_exactly", () => {
    const ours = canonicalize(parse(toHtml(fixture(), HtmlOpts.default())));
    const golden = canonicalize(parse(GOLDEN));
    const ea: El[] = [];
    const eb: El[] = [];
    findAll(ours, cls("node-embed"), ea);
    findAll(golden, cls("node-embed"), eb);
    const a = ea.map(htmlOf);
    const b = eb.map(htmlOf);
    expect(a.length, "the fixture has a player and a row").toBe(2);
    expect(
      a.every((e) => !e.includes("<iframe")),
      `never an iframe: ${JSON.stringify(a)}`,
    ).toBe(true);
    const row = a[1] ?? "";
    expect(row.includes('class="is-row os-embed"') && !row.includes("os-embed-foot"), row).toBe(true);
    expect(a, "embed subtrees (writer: src/html/write/embed.rs)").toEqual(b);
  });

  test("widths_and_the_standalone_page_change_only_their_documented_parts", () => {
    const doc = fixture();
    const narrow = canonical(toHtml(doc, HtmlOpts.default()));
    for (const [w, klass] of [
      ["wide", "os-doc os-doc--wide"],
      ["full", "os-doc os-doc--full"],
    ] as const) {
      const width = Width.fromStr(w);
      const out = canonical(toHtml(doc, { ...HtmlOpts.default(), width }));
      expect(replacen1(out, klass, "os-doc os-doc--narrow")).toBe(narrow);
    }
    const page = toHtml(doc, { ...HtmlOpts.default(), standalone: true });
    const body = parse(page);
    const root = find(body, "the doc root", cls("os-doc")).clone();
    let open = canonical(htmlOf(root));
    open = replacen1(open, 'class="is-open os-expand"', 'class="os-expand"');
    open = replacen1(
      open,
      'aria-expanded="true" aria-label="Collapse"',
      'aria-expanded="false" aria-label="Expand"',
    );
    open = replacen1(open, '<div class="os-expand-body">', '<div class="os-expand-body" style="display: none">');
    expect(open, "open expands (row: closed `expand` body) are the standalone page's only difference").toBe(narrow);
  });

  test("server_html_is_a_fixed_point_of_reading_and_writing", () => {
    const doc = fixture();
    const once = toHtml(doc, HtmlOpts.default());
    expect(toHtml(fromHtml(once), HtmlOpts.default())).toBe(once);
  });
});
