// Typed `<!-- os-unknown -->` in paragraphs, code blocks, and inline code is content. It is neither eaten nor counted.
// Only real markers (comments or `span.os-unknown`) count, and only in blocks holding unread inline content.
import {
  HtmlOpts,
  type Json,
  WriteSource,
  fromHtml,
  fromHtmlOnto,
  fromMarkdownOnto,
  readFull,
  renderPage,
  toHtml,
  toMarkdownWith,
  toText,
} from "../../index.ts";
import { PL, PU, fresh, ids } from "./cases.ts";
import { assert, assertEq, count, page, replaceAll, replacen, save, saved, state } from "./page.ts";

const MARKER = "<!-- os-unknown -->";
const SPAN = '<span class="os-unknown">Content this version cannot show</span>';

const textNode = (t: string): Json => ({ type: "text", text: t });

/** A page whose text holds the marker as typed content, everywhere it can. */
function typed(): Json {
  const code: Json = { type: "text", text: MARKER, marks: [{ type: "code" }] };
  return {
    type: "doc",
    content: [
      { type: "paragraph", attrs: { blockId: "pt00000001" }, content: [textNode(`see ${MARKER} here`)] },
      { type: "paragraph", attrs: { blockId: "pt00000002" }, content: [textNode(MARKER)] },
      { type: "codeBlock", attrs: { blockId: "pc00000001" }, content: [textNode(MARKER)] },
      { type: "paragraph", attrs: { blockId: "pt00000003" }, content: [textNode("inline "), code, textNode(" code")] },
    ],
  };
}

function typed_markers_round_trip_byte_identical(): void {
  const [y, f] = page(typed(), true);
  const s0 = state(y);
  const read = readFull(f);
  const rendered = renderPage(f);
  const mds = [toMarkdownWith(read.doc, ids()), rendered.markdown(ids())];
  const htmls = [toHtml(read.doc, HtmlOpts.default()), rendered.html(HtmlOpts.default())];
  for (const md of mds) {
    const next = fromMarkdownOnto(read.doc, md);
    saved(save(y, f, next, WriteSource.Markdown(md)));
    assert(state(y).eq(s0), `markdown write changed typed markers:\n${md}`);
  }
  for (const html of htmls) {
    const next = fromHtmlOnto(read.doc, html);
    saved(save(y, f, next, WriteSource.Html(html)));
    assert(state(y).eq(s0), `HTML write changed typed markers:\n${html}`);
  }
}

function typed_markers_never_stand_for_a_lost_real_one_in_markdown(): void {
  const pg = fresh(true);
  const s0 = state(pg.y);
  const real = pg.renderedMd();
  for (const fake of ["\\<!-- os-unknown -->", "`<!-- os-unknown -->`", "&lt;!-- os-unknown --&gt;"]) {
    const md = replaceAll(replacen(real, MARKER, "", 1), "world and more", `world ${fake} and more`);
    const next = fromMarkdownOnto(pg.read().doc, md);
    const err = save(pg.y, pg.f, next, WriteSource.Markdown(md));
    assertEq(err?.blockIds().join(","), PU, `not refused with ${fake}:\n${md}`);
    assert(state(pg.y).eq(s0), "a refused write changed the page");
  }
}

function typed_markers_never_stand_for_a_lost_real_one_in_html(): void {
  const pg = fresh(true);
  const s0 = state(pg.y);
  const real = pg.renderedHtml();
  const fakes = [`<code>${SPAN}</code>`, '&lt;span class="os-unknown"&gt;', `<pre>${SPAN}</pre>`];
  for (const fake of fakes) {
    const html = replaceAll(replacen(real, SPAN, "", 1), "world and more", `world ${fake} and more`);
    const next = fromHtmlOnto(pg.read().doc, html);
    const err = save(pg.y, pg.f, next, WriteSource.Html(html));
    assertEq(err?.blockIds().join(","), PU, `not refused with ${fake}:\n${html}`);
    assert(state(pg.y).eq(s0), "a refused write changed the page");
  }
}

function a_real_marker_where_nothing_is_unread_adds_and_refuses_nothing(): void {
  const pg = fresh(true);
  let md = replaceAll(pg.renderedMd(), "Other text", `Other ${MARKER}text`);
  const next = fromMarkdownOnto(pg.read().doc, md);
  saved(save(pg.y, pg.f, next, WriteSource.Markdown(md)));
  pg.intact();
  assertEq(pg.line("po00000001"), "Other text");
  md = replaceAll(replacen(pg.renderedMd(), MARKER, "", 1), "world and more", "world and MORE");
  md = replaceAll(md, "Other text", `Other ${MARKER}text`);
  const err = save(pg.y, pg.f, fromMarkdownOnto(pg.read().doc, md), WriteSource.Markdown(md));
  assertEq(err?.blockIds().join(","), PU, md);
}

/** Rust `s.splitn(n, pat)`. */
function splitn(s: string, n: number, pat: string): string[] {
  const out: string[] = [];
  let rest = s;
  while (out.length < n - 1) {
    const at = rest.indexOf(pat);
    if (at < 0) break;
    out.push(rest.slice(0, at));
    rest = rest.slice(at + pat.length);
  }
  out.push(rest);
  return out;
}

/**
 * The HTML reader (eb-html) and the check see the same markers: a real span is skipped by `from_html` and counts;
 * one inside `code` stays text and does not count.
 */
function html_reader_and_check_agree_on_real_markers(): void {
  const pg = fresh(true);
  const real = pg.renderedHtml();
  const parts = splitn(real, 3, SPAN);
  const [a, b, c] = [parts[0] ?? "", parts[1] ?? "", parts[2] ?? ""];
  let html = replaceAll(`${a}<code>${SPAN}</code>${b}${SPAN}${c}`, "world and more", "world and MORE");
  html = replaceAll(html, " tail", " TAIL");
  const read = fromHtml(html);
  const text = toText(read);
  assertEq(count(text, "Content this version cannot show"), 1, `reader: ${text}`);
  const err = save(pg.y, pg.f, fromHtmlOnto(pg.read().doc, html), WriteSource.Html(html));
  assertEq(err?.blockIds().join(","), PU, `check:\n${html}`);
  html = replaceAll(`${a}${SPAN}${b}${SPAN}${c}`, " tail", " TAIL");
  saved(save(pg.y, pg.f, fromHtmlOnto(pg.read().doc, html), WriteSource.Html(html)));
  pg.intact();
  assertEq(pg.line(PL), "item [futureInline] TAIL");
}

/**
 * The check's first-choice token, typed into the page (in a paragraph and right after a real marker), changes
 * neither the counts nor the refusal.
 */
function typed_first_choice_token_changes_nothing(): void {
  const token = "\u{10FFF0}\u{10FFF3}\u{10FFF1}0\u{10FFF2}";
  const pg = fresh(true);
  const s0 = state(pg.y);
  const losePu = replaceAll(replacen(pg.renderedMd(), MARKER, "", 1), "world and more", "world and MORE");
  let typedMd = replaceAll(replaceAll(losePu, "Other text", `Other ${token} text`), MARKER, `${MARKER}${token}`);
  assert(typedMd.includes(`${MARKER}${token}`), typedMd);
  for (const md of [losePu, typedMd]) {
    const err = save(pg.y, pg.f, fromMarkdownOnto(pg.read().doc, md), WriteSource.Markdown(md));
    assertEq(err?.blockIds().join(","), PU, md);
    assert(state(pg.y).eq(s0), "a refused write changed the page");
  }
  const keep = replaceAll(pg.renderedMd(), "world and more", "world and MORE");
  typedMd = replaceAll(replaceAll(keep, "Other text", `Other ${token} text`), MARKER, `${MARKER}${token}`);
  const err = save(pg.y, pg.f, fromMarkdownOnto(pg.read().doc, typedMd), WriteSource.Markdown(typedMd));
  if (err !== undefined) throw new Error(`${err.toString()}\n${typedMd}`);
  pg.intact();
  assertEq(pg.line(PU), `Hello [futureInline]${token}world and MORE`);
}

/** The `#[test]`s of this module, by their Rust names. */
export const TESTS: Record<string, () => void> = {
  typed_markers_round_trip_byte_identical,
  typed_markers_never_stand_for_a_lost_real_one_in_markdown,
  typed_markers_never_stand_for_a_lost_real_one_in_html,
  a_real_marker_where_nothing_is_unread_adds_and_refuses_nothing,
  html_reader_and_check_agree_on_real_markers,
  typed_first_choice_token_changes_nothing,
};
