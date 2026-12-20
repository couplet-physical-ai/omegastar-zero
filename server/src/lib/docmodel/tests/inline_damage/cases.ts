// Hand cases cover unknown inline elements and lossy atoms (entity links lacking kind and id, read as `@Ana`).
// Check word edits, unchanged saves, removed placeholders and omitted blocks in every format.
import type * as Y from "yjs";
import {
  type Doc,
  HtmlOpts,
  type Json,
  MarkdownOpts,
  type PageRead,
  WriteSource,
  fromHtmlOnto,
  fromMarkdownOnto,
  readFull,
  renderPage,
  toHtml,
  toMarkdownWith,
  writeY,
} from "../../index.ts";
import {
  type Seen,
  assert,
  assertEq,
  count,
  edit,
  line,
  page,
  replaceAll,
  replacen,
  save,
  savePlain,
  saved,
  state,
  unread,
  without,
} from "./page.ts";

export const PU = "pu00000001";
export const PM = "pm00000001";
export const PL = "pl00000001";
const UNKNOWN_LINE = "Hello [futureInline]world and more";
const LINK_LINE = "Ping [entityLink] about the plan";
const MARKER = "<!-- os-unknown -->";

/**
 * heading, a paragraph with `futureInline` between runs, one with a kind- and id-less entityLink, a list item holding
 * another `futureInline`, a plain paragraph.
 */
const unknown = (): Json => ({
  type: "futureInline",
  attrs: { flavor: "newer", weight: 3 },
  content: [{ type: "text", text: "hidden inner" }],
});

const text = (t: string): Json => ({ type: "text", text: t });

export function fixture(): Json {
  return {
    type: "doc",
    content: [
      { type: "heading", attrs: { blockId: "hd00000001", level: 2 }, content: [text("Plan")] },
      { type: "paragraph", attrs: { blockId: PU }, content: [text("Hello "), unknown(), text("world and more")] },
      {
        type: "paragraph",
        attrs: { blockId: PM },
        content: [text("Ping "), { type: "entityLink", attrs: { label: "@Ana" } }, text(" about the plan")],
      },
      {
        type: "bulletList",
        attrs: { blockId: "bl00000001" },
        content: [
          {
            type: "listItem",
            attrs: { blockId: "li00000001" },
            content: [{ type: "paragraph", attrs: { blockId: PL }, content: [text("item "), unknown(), text(" tail")] }],
          },
        ],
      },
      { type: "paragraph", attrs: { blockId: "po00000001" }, content: [text("Other text")] },
    ],
  };
}

export class Pg {
  constructor(
    public y: Y.Doc,
    public f: Y.XmlFragment,
    public before: Seen[],
  ) {}

  read(): PageRead {
    return readFull(this.f);
  }

  md(): string {
    return toMarkdownWith(this.read().doc, ids());
  }

  renderedMd(): string {
    return renderPage(this.f).markdown(ids());
  }

  renderedHtml(): string {
    return renderPage(this.f).html(HtmlOpts.default());
  }

  line(id: string): string {
    const l = line(this.y, this.f, id);
    if (l === undefined) throw new Error(`block ${id} gone`);
    return l;
  }

  /** Every planted element is still there: the same Yjs item, attrs and content, in the same block. */
  intact(): void {
    assertEq(unread(this.y, this.f), this.before, "an unread inline element changed");
  }
}

export function fresh(utf16: boolean): Pg {
  const [y, f] = page(fixture(), utf16);
  const before = unread(y, f);
  assertEq(before.length, 3, `planted: ${JSON.stringify(before)}`);
  return new Pg(y, f, before);
}

export function ids(): MarkdownOpts {
  return { ...MarkdownOpts.default(), blockIds: true };
}

function mdDoc(pg: Pg, md: string): Doc {
  return fromMarkdownOnto(pg.read().doc, md);
}

function notRefused(e: unknown, msg: string): asserts e {
  if (e === undefined) throw new Error(msg);
}

function json_word_edits_keep_the_unknown_inline_in_place(): void {
  for (const utf16 of [false, true]) {
    const pg = fresh(utf16);
    let next = edit(pg.read().doc, PU, "world and more", "world and much more");
    saved(save(pg.y, pg.f, next, WriteSource.Json));
    pg.intact();
    assertEq(pg.line(PU), "Hello [futureInline]world and much more");
    next = edit(pg.read().doc, PU, "Hello ", "Hi there ");
    saved(save(pg.y, pg.f, next, WriteSource.Json));
    pg.intact();
    assertEq(pg.line(PU), "Hi there [futureInline]world and much more");
  }
}

function json_word_edit_keeps_the_lossy_link_and_its_text_once(): void {
  const pg = fresh(true);
  const next = edit(pg.read().doc, PM, "about the plan", "about the new plan");
  saved(save(pg.y, pg.f, next, WriteSource.Json));
  pg.intact();
  assertEq(pg.line(PM), "Ping [entityLink] about the new plan");
}

/**
 * Markdown without markers (`to_markdown` of the read) still carries the lossy text, but an edited block holding
 * an unknown element has no marker for it: refused.
 */
function markdown_without_markers_keeps_lossy_and_refuses_unknown_edits(): void {
  const pg = fresh(true);
  let md = replaceAll(pg.md(), "about the plan", "about the PLAN");
  saved(save(pg.y, pg.f, mdDoc(pg, md), WriteSource.Markdown(md)));
  pg.intact();
  assertEq(pg.line(PM), "Ping [entityLink] about the PLAN");
  const s0 = state(pg.y);
  md = replaceAll(pg.md(), "world and more", "world and MORE");
  const err = save(pg.y, pg.f, mdDoc(pg, md), WriteSource.Markdown(md));
  notRefused(err, `not refused:\n${md}`);
  assertEq([err.blockIds(), err.blocks[0]?.placeholders], [[PU], [MARKER]]);
  assert(state(pg.y).eq(s0), "a refused write changed the page");
}

function rendered_markdown_markers_are_read_as_nothing(): void {
  const pg = fresh(true);
  let md = pg.renderedMd();
  assertEq(count(md, "<!-- os-unknown -->"), 2, md);
  md = replaceAll(replaceAll(md, "world and more", "world and MORE"), "item ", "item one ");
  saved(save(pg.y, pg.f, mdDoc(pg, md), WriteSource.Markdown(md)));
  pg.intact();
  assertEq(pg.line(PU), "Hello [futureInline]world and MORE");
  assertEq(pg.line(PL), "item one [futureInline] tail");
}

function html_word_edits_keep_both(): void {
  const pg = fresh(false);
  const html = replaceAll(toHtml(pg.read().doc, HtmlOpts.default()), "about the plan", "about the PLAN");
  const next = fromHtmlOnto(pg.read().doc, html);
  saved(save(pg.y, pg.f, next, WriteSource.Html(html)));
  pg.intact();
  assertEq(pg.line(PM), "Ping [entityLink] about the PLAN");
  assertEq(pg.line(PU), UNKNOWN_LINE);
}

/** Depends on the HTML reader skipping `span.os-unknown` (eb-html). */
function rendered_html_markers_are_read_as_nothing(): void {
  const pg = fresh(true);
  let html = pg.renderedHtml();
  assertEq(count(html, 'class="os-unknown"'), 2, html);
  html = replaceAll(html, "world and more", "world and MORE");
  const next = fromHtmlOnto(pg.read().doc, html);
  saved(save(pg.y, pg.f, next, WriteSource.Html(html)));
  pg.intact();
  assertEq(pg.line(PU), "Hello [futureInline]world and MORE");
}

function unchanged_saves_write_nothing_in_every_format(): void {
  const pg = fresh(true);
  const s0 = state(pg.y);
  const read = pg.read();
  const md = pg.md();
  const rmd = pg.renderedMd();
  const html = toHtml(read.doc, HtmlOpts.default());
  const saves: [string, Doc, WriteSource][] = [
    ["json", read.doc.clone(), WriteSource.Json],
    ["markdown", fromMarkdownOnto(read.doc, md), WriteSource.Markdown(md)],
    ["rendered markdown", fromMarkdownOnto(read.doc, rmd), WriteSource.Markdown(rmd)],
    ["html", fromHtmlOnto(read.doc, html), WriteSource.Html(html)],
  ];
  for (const [name, next, source] of saves) {
    saved(save(pg.y, pg.f, next, source), `${name}: `);
    assert(state(pg.y).eq(s0), `${name}: an unchanged save changed the Yjs state`);
  }
}

function removing_the_lossy_text_from_an_edited_block_is_refused(): void {
  const pg = fresh(true);
  const s0 = state(pg.y);
  const next = edit(pg.read().doc, PM, "@Ana about", "about");
  const err = save(pg.y, pg.f, next, WriteSource.Json);
  notRefused(err, "not refused");
  assertEq(err.blockIds(), [PM]);
  assertEq(err.blocks[0]?.placeholders, ["@Ana"]);
  assertEq(err.code(), "unread_content");
  assert(err.hint().includes("`@Ana`"), err.hint());
  assert(state(pg.y).eq(s0), "a refused write changed the page");
  const md = replaceAll(pg.md(), "Ping @Ana about the plan", "Ping about the PLAN");
  const err2 = save(pg.y, pg.f, mdDoc(pg, md), WriteSource.Markdown(md));
  assertEq(err2?.blockIds().join(","), PM, md);
  assert(state(pg.y).eq(s0), "a refused write changed the page");
}

function write_y_alone_never_deletes_the_element_whose_placeholder_went(): void {
  const pg = fresh(true);
  const next = edit(pg.read().doc, PM, "@Ana about", "about");
  pg.y.transact(() => writeY(pg.f, next));
  pg.intact();
}

function removing_a_real_marker_from_an_edited_block_is_refused(): void {
  const pg = fresh(true);
  const s0 = state(pg.y);
  let md = replaceAll(replacen(pg.renderedMd(), "<!-- os-unknown -->", "", 1), "world and more", "world and MORE");
  const err = save(pg.y, pg.f, mdDoc(pg, md), WriteSource.Markdown(md));
  notRefused(err, `not refused:\n${md}`);
  assertEq(err.blockIds(), [PU]);
  assertEq(err.blocks[0]?.placeholders, ["<!-- os-unknown -->"]);
  assert(state(pg.y).eq(s0), "a refused write changed the page");
  md = replacen(pg.renderedMd(), "<!-- os-unknown -->", "", 1);
  saved(save(pg.y, pg.f, mdDoc(pg, md), WriteSource.Markdown(md)), "unedited: ");
  assert(state(pg.y).eq(s0), "a block left as it was changed");
}

/**
 * JSON has no marker. An edit is ambiguous when it is not wholly on one side of an unknown element in both alignments.
 * Text changes around it, insertion at its position, or removal of either adjacent space are refused. One-sided edits
 * keep the element in place.
 */
function json_edits_touching_the_unknown_inline_are_refused(): void {
  let pg = fresh(true);
  const s0 = state(pg.y);
  const touching: [string, string, string][] = [
    [PU, "Hello world and more", "Bye"],
    [PL, "item ", "item one "],
    [PL, " tail", "tail"],
  ];
  for (const [id, from, to] of touching) {
    const next = edit(pg.read().doc, id, from, to);
    const err = save(pg.y, pg.f, next, WriteSource.Json);
    notRefused(err, `\`${from}\` -> \`${to}\` not refused`);
    assertEq(err.blockIds(), [id]);
    const b = err.blocks[0];
    assert(b !== undefined && b.ambiguous && b.placeholders.length === 0, JSON.stringify(err.toJSON()));
    assert(err.hint().includes(MARKER), err.hint());
    assert(state(pg.y).eq(s0), "a refused write changed the page");
  }
  const next = edit(pg.read().doc, PU, "Hello ", "Hi, hello ");
  saved(save(pg.y, pg.f, next, WriteSource.Json));
  pg.intact();
  assertEq(pg.line(PU), "Hi, hello [futureInline]world and more");
  pg = fresh(true);
  const sided: [string, string, string, string][] = [
    [PU, "Hello ", "Hi", "Hi[futureInline]world and more"],
    [PL, " tail", "-tail", "item [futureInline]-tail"],
  ];
  for (const [id, from, to, want] of sided) {
    const edited = edit(pg.read().doc, id, from, to);
    saved(save(pg.y, pg.f, edited, WriteSource.Json), `\`${from}\` -> \`${to}\`: `);
    pg.intact();
    assertEq(pg.line(id), want, "the change lies entirely on one side in every alignment");
  }
}

/** The holder rule: an omitted block holding unread inline content stays, reduced to that content. */
const make = (pg: Pg, f: number): [Doc, string] => {
  const read = pg.read();
  const gone = without(without(read.doc, PU), PM);
  switch (f) {
    case 0:
      return [gone, ""];
    case 1: {
      const md = toMarkdownWith(gone, ids());
      return [fromMarkdownOnto(read.doc, md), md];
    }
    default: {
      const html = toHtml(gone, HtmlOpts.default());
      return [fromHtmlOnto(read.doc, html), html];
    }
  }
};

function omitting_a_block_keeps_its_unread_inline_in_every_format(): void {
  for (let f = 0; f < 3; f++) {
    const pg = fresh(true);
    const [next, body] = make(pg, f);
    const source = [WriteSource.Json, WriteSource.Markdown(body), WriteSource.Html(body)][f] as WriteSource;
    saved(save(pg.y, pg.f, next, source), `format ${f}: `);
    pg.intact();
    assertEq(pg.line(PU), "[futureInline]", `format ${f}`);
    assertEq(pg.line(PM), "[entityLink]", `format ${f}`);
  }
}

function reads_mark_the_damage(): void {
  const pg = fresh(true);
  const read = pg.read();
  assert(read.damage.lossy.has(PM) && read.damage.lossy.has(PU), JSON.stringify(read.damage.toJSON()));
  assertEq(read.damage.unknown.filter((u) => u.inBlock === PU).length, 1);
  assertEq(pg.line(PU), UNKNOWN_LINE);
  assertEq(pg.line(PM), LINK_LINE);
}

/**
 * An insertion exactly at the unknown element is ambiguous by text alone: markdown places the element at the real
 * marker (`write_y_checked`); JSON cannot say, so it is refused.
 */
function insertion_at_the_element_follows_the_marker(): void {
  let pg = fresh(true);
  let md = replaceAll(pg.renderedMd(), "item <!-- os-unknown --> tail", "item one <!-- os-unknown --> tail");
  assert(md.includes("item one <!-- os-unknown --> tail"), md);
  saved(save(pg.y, pg.f, mdDoc(pg, md), WriteSource.Markdown(md)));
  pg.intact();
  assertEq(pg.line(PL), "item one [futureInline] tail");
  md = replaceAll(pg.renderedMd(), "item one <!-- os-unknown --> tail", "item one <!-- os-unknown -->two tail");
  saved(save(pg.y, pg.f, mdDoc(pg, md), WriteSource.Markdown(md)));
  assertEq(pg.line(PL), "item one [futureInline]two tail");
  pg = fresh(true);
  const next = edit(pg.read().doc, PL, "item ", "item one ");
  const err = save(pg.y, pg.f, next, WriteSource.Json);
  assert(err !== undefined && err.blocks[0]?.ambiguous === true, "a JSON insertion at the element must be refused");
}

/** The two-call form (check, then plain `write_y`) keeps the elements too; only the marker position is lost. */
function check_then_plain_write_y_keeps_the_elements(): void {
  const pg = fresh(true);
  const md = replaceAll(replaceAll(pg.renderedMd(), "world and more", "world and MORE"), "item ", "item one ");
  saved(savePlain(pg.y, pg.f, mdDoc(pg, md), WriteSource.Markdown(md)));
  pg.intact();
  assertEq(pg.line(PU), "Hello [futureInline]world and MORE");
}

/** The same through rendered HTML: the element goes where the `span.os-unknown` is. */
function insertion_at_the_element_follows_the_html_marker(): void {
  const pg = fresh(true);
  const span = '<span class="os-unknown">Content this version cannot show</span>';
  const html = replaceAll(pg.renderedHtml(), `item ${span} tail`, `item one ${span} tail`);
  assert(html.includes(`item one ${span}`), html);
  const next = fromHtmlOnto(pg.read().doc, html);
  saved(save(pg.y, pg.f, next, WriteSource.Html(html)));
  pg.intact();
  assertEq(pg.line(PL), "item one [futureInline] tail");
}

/** The `#[test]`s of this module, by their Rust names. */
export const TESTS: Record<string, () => void> = {
  json_word_edits_keep_the_unknown_inline_in_place,
  json_word_edit_keeps_the_lossy_link_and_its_text_once,
  markdown_without_markers_keeps_lossy_and_refuses_unknown_edits,
  rendered_markdown_markers_are_read_as_nothing,
  html_word_edits_keep_both,
  rendered_html_markers_are_read_as_nothing,
  unchanged_saves_write_nothing_in_every_format,
  removing_the_lossy_text_from_an_edited_block_is_refused,
  write_y_alone_never_deletes_the_element_whose_placeholder_went,
  removing_a_real_marker_from_an_edited_block_is_refused,
  json_edits_touching_the_unknown_inline_are_refused,
  omitting_a_block_keeps_its_unread_inline_in_every_format,
  reads_mark_the_damage,
  insertion_at_the_element_follows_the_marker,
  check_then_plain_write_y_keeps_the_elements,
  insertion_at_the_element_follows_the_html_marker,
};
