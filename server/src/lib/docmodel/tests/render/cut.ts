// Pages beyond the read limits show a marker where reading stopped and report the first omitted element as
// `Damage.cut` (`wasCut()`). Complete pages have no cut or marker.
import { expect, test } from "bun:test";
import * as Y from "yjs";
import {
  FRAGMENT,
  HtmlOpts,
  MAX_TEXT,
  MarkdownOpts,
  Node,
  type PageRender,
  readFull,
  renderPage,
  repair,
  writeY,
} from "../../index.ts";
import type { Json, JsonObject } from "../../index.ts";
import { canonical } from "./canon.ts";
import * as plant from "./plant.ts";

const MD_CUT = "<!-- os-cut: the page continues beyond the server's read limits -->";
const TEXT_CUT = "[os-cut: the page continues beyond the server's read limits]";
const CUT_DIV = '<div class="os-cut">The page continues beyond the server\'s read limits</div>';
const END = "</div></div></div>";
/** Items of 64 KiB: more than `MAX_TEXT` holds. */
const ITEMS = 270;

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

function para(id: string, text: string): Node {
  return Node.element("paragraph", { blockId: id }, [Node.text(text, [])]);
}

function textPara(id: string, text: string): JsonObject {
  return { type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text }] };
}

/** A `kind` list (block id `listId`) of `ITEMS` items built by `item(i, text)`, then the blocks `after`. */
function longList(kind: string, listId: string, item: (i: number, text: string) => Json, after: Json[]): Json {
  const filler = "x".repeat(64 << 10);
  const items: Json[] = [];
  for (let i = 0; i < ITEMS; i++) items.push(item(i, `item ${i} ${filler}`));
  const list: Json = { type: kind, attrs: { blockId: listId }, content: items };
  return { type: "doc", content: [list, ...after] };
}

/** How many items of list `id` the plain read shows. */
function itemsRead(f: Y.XmlFragment, id: string): number {
  return readFull(f).doc.findBlock(id)?.content.length ?? 0;
}

/** The render read and `readFull` agree on the damage and on `cut`; returns the render. */
function render(f: Y.XmlFragment, cut: string | undefined): PageRender {
  const page = renderPage(f);
  const read = readFull(f);
  expect(page.damage.toJSON(), "the render read reports what read_full does").toEqual(read.damage.toJSON());
  expect(page.damage.cut).toBe(cut);
  expect([page.wasCut(), read.wasCut()]).toEqual([cut !== undefined, cut !== undefined]);
  if (cut !== undefined) {
    const reason = page.damage.unreadable.get(cut);
    expect(reason !== undefined && reason.includes("page limits"), JSON.stringify(page.damage)).toBe(true);
  }
  return page;
}

function tailOf(s: string): string {
  return s.slice(Math.max(0, s.length - 300));
}

export function tests(): void {
  test("a_first_block_past_max_text_reads_as_the_cut_not_as_an_empty_page", () => {
    const big = "y".repeat(MAX_TEXT + 1);
    const root = Node.element("doc", {}, [para("bigpara001", big), para("after00001", "after")]);
    const y = new Y.Doc();
    const f = y.getXmlFragment(FRAGMENT);
    writeY(f, repair(root));
    const page = render(f, "bigpara001");
    expect(page.damage.holders.size, `the page itself holds the block: ${JSON.stringify([...page.damage.holders])}`).toBe(
      0,
    );
    const body = `<div class="os-doc os-doc--narrow"><div><div class="os-doc-body">${CUT_DIV}${END}`;
    expect(canonical(page.html(HtmlOpts.default())), "the marker and nothing else").toBe(canonical(body));
    for (const blockIds of [false, true]) {
      expect(page.markdown({ ...MarkdownOpts.default(), blockIds })).toBe(`${MD_CUT}\n`);
    }
    expect(page.text()).toBe(TEXT_CUT);
  });

  test("a_cut_inside_a_list_shows_in_the_list_where_the_read_stopped", () => {
    const item = (i: number, text: string): Json => ({
      type: "listItem",
      attrs: { blockId: `item${pad(i, 6)}` },
      content: [textPara(`para${pad(i, 6)}`, text)],
    });
    const tail = textPara("tailpara01", "tail end");
    const [, f] = plant.page(longList("bulletList", "list000001", item, [tail]));
    const shown = itemsRead(f, "list000001");
    expect(shown > 100 && shown < 256, `the cut falls inside the list: ${shown} items read`).toBe(true);
    const page = render(f, `item${pad(shown, 6)}`);
    expect(page.damage.holders.get(`item${pad(shown, 6)}`)).toBe("list000001");
    const html = canonical(page.html(HtmlOpts.default()));
    expect(html.split("os-cut").length - 1).toBe(1);
    const last = html.lastIndexOf(`item ${shown - 1} x`);
    if (last < 0) throw new Error("the last item read shows");
    const rest = html.slice(last);
    const closes = rest.endsWith(`${CUT_DIV}</li></ul>${END}`);
    expect(closes, `the marker closes the list in an item of its own: ${tailOf(rest)}`).toBe(true);
    const md = page.markdown(MarkdownOpts.default());
    expect(md.endsWith(`\n  ${MD_CUT}\n`), `indented in its list item: ${tailOf(md)}`).toBe(true);
    const text = page.text();
    expect(text.endsWith(`\n${TEXT_CUT}`), tailOf(text)).toBe(true);
    expect(
      [html, md, text].some((s) => s.includes("tail end")),
      "nothing past the cut",
    ).toBe(false);
  });

  test("a_cut_where_no_block_fits_ends_the_page_with_the_marker", () => {
    const item = (i: number, text: string): Json => ({
      type: "decisionItem",
      attrs: { blockId: `dec${pad(i, 7)}` },
      content: [{ type: "text", text }],
    });
    const [, f] = plant.page(longList("decisionList", "dlist00001", item, []));
    const shown = itemsRead(f, "dlist00001");
    expect(shown > 100 && shown < 256, `the cut falls inside the list: ${shown} items read`).toBe(true);
    const page = render(f, `dec${pad(shown, 7)}`);
    const html = canonical(page.html(HtmlOpts.default()));
    expect(html.endsWith(`</ul>${CUT_DIV}${END}`), `after the list: ${tailOf(html)}`).toBe(true);
    const md = page.markdown(MarkdownOpts.default());
    expect(md.endsWith(`:::\n\n${MD_CUT}\n`), `after the list: ${tailOf(md)}`).toBe(true);
  });

  test("a_page_without_a_cut_has_no_marker", () => {
    const doc: Json = { type: "doc", content: [textPara("onlypara01", "short")] };
    const [, f] = plant.page(doc);
    const page = render(f, undefined);
    const all = [page.html(HtmlOpts.default()), page.markdown(MarkdownOpts.default()), page.text()];
    expect(
      all.every((s) => !s.includes("os-cut")),
      JSON.stringify(all),
    ).toBe(true);
  });
}
