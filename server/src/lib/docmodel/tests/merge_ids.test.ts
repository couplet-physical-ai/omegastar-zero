// New blocks avoid ids held by stored blocks and ids previously assigned to blocks that were deleted.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  type Doc,
  FRAGMENT,
  HtmlOpts,
  MarkdownOpts,
  RebaseConflict,
  WriteSource,
  fromHtmlOnto,
  fromMarkdownOnto,
  rebaseOnto,
  seedNewBlockIds,
  toHtml,
  toMarkdownWith,
  validate,
  writeY,
  writeYChecked,
} from "../index.ts";
import type { Json } from "../index.ts";
import * as json from "../json.ts";

/** Rust `replacen(from, to, 1)` (no `$` patterns). */
function replacen(s: string, from: string, to: string): string {
  const i = s.indexOf(from);
  return i < 0 ? s : s.slice(0, i) + to + s.slice(i + from.length);
}

/** Rust `replace(from, to)`: every occurrence. */
function replaceAll(s: string, from: string, to: string): string {
  return s.split(from).join(to);
}

/** serde_json of a document (sorted keys, `50` and `50.0` apart): equal exactly when Rust's `==` holds. */
function j(d: Doc): string {
  return json.stringify(d.toJson());
}

function md(d: Doc): string {
  return toMarkdownWith(d, { ...MarkdownOpts.default(), blockIds: true });
}

function start(): Doc {
  const x = { type: "paragraph", attrs: { blockId: "xblock001x" }, content: [{ type: "text", text: "alpha" }] };
  return validate({ type: "doc", content: [x] });
}

function ids(d: Doc): string[] {
  return d.blocks().flatMap((b) => b.blockId() ?? []);
}

/** Write 1: the agent adds N after X. Returns the page and N's id. */
function withN(): [Doc, string] {
  const page = start();
  const one = fromMarkdownOnto(page, `${md(page)}\nnew N\n`);
  const n = ids(one)[1];
  if (n === undefined) throw new Error(`N got no id: ${JSON.stringify(one.toJson())}`);
  return [one, n];
}

/**
 * Seed `8549336170044528086` produces [P0 empty, P1 text, P2 empty, P3 empty].
 * The write deletes P2 and P3, then inserts two copies of P0 in Markdown and HTML.
 */
const p = (id: string, t: string): Json => ({
  type: "paragraph",
  attrs: { blockId: id },
  content: t === "" ? [] : [{ type: "text", text: t }],
});

const copies = (s: string): string => replaceAll(replaceAll(s, "ptwo00001x", "pzero0001x"), "pthree001x", "pzero0001x");

function shape(p1: string): [Doc, string, string] {
  const page = validate({
    type: "doc",
    content: [p("pzero0001x", ""), p("pone00001x", "text"), p("ptwo00001x", ""), p("pthree001x", "")],
  });
  const html = toHtml(page, HtmlOpts.default());
  return [
    page.clone(),
    replacen(replacen(copies(md(page)), ">text<", `>${p1}<`), "\ntext\n", `\n${p1}\n`),
    replacen(copies(html), ">text<", `>${p1}<`),
  ];
}

function noIds(d: Doc): [string, string][] {
  return d.blocks().map((b) => [b.type, b.plainText()]);
}

/** The agent's write adding N after X with no id marker, as markdown and as HTML, written against `base`. */
function addN(base: Doc): [number, string][] {
  const html = toHtml(base, HtmlOpts.default());
  return [
    [0, `${md(base)}\nnew N\n`],
    [1, replacen(html, "alpha</p>", "alpha</p><p>new N</p>")],
  ];
}

function onto(fmt: number, cur: Doc, text: string): Doc {
  return fmt === 0 ? fromMarkdownOnto(cur, text) : fromHtmlOnto(cur, text);
}

function texts(d: Doc): string[] {
  return d.blocks().map((b) => b.plainText());
}

function withY(d: Doc): Doc {
  const v = d.toJson();
  const y = { type: "paragraph", attrs: { blockId: "thirdy001x" }, content: [{ type: "text", text: "Y" }] };
  const content = json.get(v, "content");
  if (Array.isArray(content)) content.push(json.clone(y));
  return validate(v);
}

describe("tests", () => {
  /** One write deletes N and adds M after X: M must not take N's id (`IdFiller::avoid`). */
  test("a_block_added_where_one_was_deleted_in_the_same_write_gets_a_new_id", () => {
    const [one, n] = withN();
    const two = fromMarkdownOnto(one, `${md(start())}\nnew M\n`);
    const m = ids(two)[1] ?? "";
    expect(m, "M took the id of N, deleted in the same write").not.toBe(n);
    expect(two.blocks()[1]?.plainText()).toBe("new M");
  });

  /** Write 2 deletes N; write 3 adds M after X: M must not take N's old id either. */
  test("a_block_added_after_an_earlier_delete_gets_a_new_id", () => {
    const [one, n] = withN();
    const two = fromMarkdownOnto(one, md(start()));
    expect(ids(two), "write 2 deletes N").toEqual(["xblock001x"]);
    const three = fromMarkdownOnto(two, `${md(two)}\nnew M\n`);
    const m = ids(three)[1] ?? "";
    expect(m, "M took N's id, deleted one write earlier").not.toBe(n);
  });

  /** Ids alone: moving ids between equal blocks is a no-op in both formats (the stored page, every id kept). */
  test("soak_seed_8549336170044528086_moving_ids_between_equal_blocks_is_a_no_op_in_both_formats", () => {
    const [page, mdText, html] = shape("text");
    expect(j(fromMarkdownOnto(page, mdText)), "markdown").toBe(j(page));
    expect(j(fromHtmlOnto(page, html)), "html").toBe(j(page));
  });

  /**
   * Editing P1 deletes P2 and P3 in both formats. Their removed ids delete anchored blocks; the copies get fresh ids.
   */
  test("the_same_shape_with_a_real_edit_deletes_p2_and_p3_in_both_formats", () => {
    const [page, mdText, html] = shape("text edited");
    const byMd = fromMarkdownOnto(page, mdText);
    const byHtml = fromHtmlOnto(page, html);
    for (const [what, d] of [
      ["markdown", byMd],
      ["html", byHtml],
    ] as const) {
      const got = ids(d);
      expect(got.length, `${what}: ${JSON.stringify(got)}`).toBe(4);
      expect(got.slice(0, 2), what).toEqual(["pzero0001x", "pone00001x"]);
      expect(
        got.some((i) => i === "ptwo00001x" || i === "pthree001x"),
        `${what}: ${JSON.stringify(got)}`,
      ).toBe(false);
      expect(d.blocks()[1]?.plainText(), what).toBe("text edited");
    }
    expect(noIds(byMd), "both formats give the same page (the copies' new ids differ)").toEqual(noIds(byHtml));
    const y = new Y.Doc();
    const frag = y.getXmlFragment(FRAGMENT);
    y.transact(() => writeY(frag, page));
    const w = y.transact(() => writeYChecked(frag, byMd, WriteSource.Markdown(mdText)));
    expect(w.deleted, "the write names what it deleted").toEqual(["ptwo00001x", "pthree001x"]);
  });

  /** New ids are random but well formed: 10 characters of [0-9a-z], unique on the page. */
  test("new_ids_keep_the_block_id_format_and_are_unique", () => {
    const [page, mdText] = shape("text edited");
    const got = ids(fromMarkdownOnto(page, mdText));
    expect(got.every((i) => /^[0-9a-z]{10}$/.test(i))).toBe(true);
    expect(new Set(got).size, JSON.stringify(got)).toBe(got.length);
  });

  /** Retry safety rests on the no-op rule: the same write-back applied again returns the stored page (no new ids). */
  test("retrying_the_same_write_back_is_a_no_op_in_both_formats", () => {
    const page0 = start();
    for (const [fmt, text] of addN(page0)) {
      const one = onto(fmt, page0, text);
      expect(texts(one)).toEqual(["alpha", "new N"]);
      expect(j(onto(fmt, one, text)), `format ${fmt}: the retry changed the page`).toBe(j(one));
    }
  });

  /**
   * A whole-page retry after another edit writes the agent's version.
   * Y disappears, and N is recreated without duplication.
   * The server uses its base-version (`if_match`) path here.
   */
  test("a_two_way_retry_after_another_edit_writes_its_own_page", () => {
    const page0 = start();
    for (const [fmt, text] of addN(page0)) {
      const one = onto(fmt, page0, text);
      const third = withY(one);
      const retry = onto(fmt, third, text);
      expect(texts(retry), `format ${fmt}`).toEqual(["alpha", "new N"]);
      expect(ids(retry)[1], `format ${fmt}: N is re-created`).not.toBe(ids(one)[1] as string);
    }
  });

  /**
   * Applying a retry to its old base can add N twice, with or without an intervening edit.
   * Content cannot identify retries, so the write route must deduplicate them.
   */
  test("a_retry_rebased_on_its_old_base_adds_the_block_twice_so_the_route_must_dedupe_retries", () => {
    const page0 = start();
    for (const [fmt, text] of addN(page0)) {
      const one = onto(fmt, page0, text);
      const mine = onto(fmt, page0, text);
      for (const current of [one.clone(), withY(one)]) {
        let got: Doc;
        try {
          got = rebaseOnto(page0, mine, current);
        } catch (e) {
          if (e instanceof RebaseConflict) throw new Error(JSON.stringify(e.toJSON()), { cause: e });
          throw e;
        }
        expect(texts(got).filter((t) => t === "new N").length, `format ${fmt}: ${JSON.stringify(texts(got))}`).toBe(2);
      }
    }
  });

  /** Property cases reproduce from their seed: with the test hook, the same seed mints the same new ids. */
  test("seeded_new_ids_reproduce", () => {
    const [page, mdText] = shape("text edited");
    const run = (): string[] => {
      seedNewBlockIds(7n);
      const got = ids(fromMarkdownOnto(page, mdText));
      seedNewBlockIds(undefined);
      return got;
    };
    expect(run()).toEqual(run());
  });
});
