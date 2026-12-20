// Counts real `span.os-unknown` placeholders per enclosing `data-block-id`.
// Only elements count, not text. The count excludes `pre`/`code` and subtrees dropped by the HTML reader.
// It walks the same parse5 tree as the reader, so both see the same elements.
import { ROOT } from "../../html/arena.ts";
import { parse } from "../../html/dom.ts";
import { parseRaw } from "../../html/mod.ts";
import { Marks } from "../inline_guard.ts";
import { count as tokensCount } from "./tokens.ts";

/** Code: no placeholder counts inside (the reader keeps its markup as text). */
const OPAQUE: readonly string[] = ["pre", "code"];

/** The placeholder `renderHtml` writes: its exact occurrences give the positions (`tokens`). */
const SPAN = '<span class="os-unknown">Content this version cannot show</span>';

/**
 * The real placeholders of `html` per block id and every `data-block-id` it carries; the unit offsets of the ones
 * written exactly as `renderHtml` writes them.
 */
export function count(html: string): Marks {
  const marks = tags(html);
  const at = tokensCount(html, SPAN, parseRaw);
  marks.at = at.at;
  marks.len = at.len;
  return marks;
}

/** The `span.os-unknown` elements of `html` per enclosing block id, and every `data-block-id` it carries. */
export function tags(html: string): Marks {
  const dom = parse(html);
  const marks = new Marks();
  // Each entry: an element id, the nearest block id around it ("" for none), and whether it sits in code.
  const stack: [number, string, boolean][] = [[ROOT, "", false]];
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [id, at, opaque] = top;
    const kids = dom.childEls(id);
    for (let i = kids.length - 1; i >= 0; i--) {
      const el = kids[i];
      if (el === undefined) continue;
      const own = el.attr("data-block-id");
      if (own !== undefined) marks.ids.add(own);
      if (el.name === "span" && !opaque && el.hasClass("os-unknown")) {
        marks.perId.set(at, (marks.perId.get(at) ?? 0) + 1);
      }
      stack.push([el.id, own ?? at, opaque || OPAQUE.includes(el.name)]);
    }
  }
  return marks;
}
