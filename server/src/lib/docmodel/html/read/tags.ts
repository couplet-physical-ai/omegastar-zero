// Plain HTML tags → handlers (after our own vocabulary and the foreign classes had their turn).
import * as blocks from "./blocks.ts";
import * as image from "./image.ts";
import * as lists from "./lists.ts";
import * as table from "./table.ts";
import { block, hardBreak, inline, skip } from "./mod.ts";
import type { Handler } from "./mod.ts";

/** The handler for a plain HTML tag; any other element is unwrapped inline. */
export function byTag(name: string): Handler {
  for (const [t, h] of tagTable()) if (t === name) return h;
  return inline;
}

let TAGS: readonly (readonly [string, Handler])[] | undefined;

/** Built on first use: the handlers live in modules that import this one. */
function tagTable(): readonly (readonly [string, Handler])[] {
  TAGS ??= [
    ["p", blocks.paragraph],
    ["h1", blocks.heading],
    ["h2", blocks.heading],
    ["h3", blocks.heading],
    ["h4", blocks.heading],
    ["h5", blocks.heading],
    ["h6", blocks.heading],
    ["ul", lists.bullet],
    ["menu", lists.bullet],
    ["dir", lists.bullet],
    ["ol", lists.ordered],
    ["blockquote", blocks.quote],
    ["pre", blocks.code],
    ["listing", blocks.code],
    ["xmp", blocks.code],
    ["plaintext", blocks.code],
    ["hr", blocks.rule],
    ["table", table.table],
    ["img", image.image],
    ["figure", image.figure],
    ["details", blocks.expand],
    ["br", hardBreak],
    ["colgroup", skip],
    ["col", skip],
    ["head", block],
    ["address", block],
    ["article", block],
    ["aside", block],
    ["body", block],
    ["caption", block],
    ["center", block],
    ["dd", block],
    ["dialog", block],
    ["div", block],
    ["dl", block],
    ["dt", block],
    ["fieldset", block],
    ["figcaption", block],
    ["footer", block],
    ["form", block],
    ["header", block],
    ["hgroup", block],
    ["html", block],
    ["legend", block],
    ["li", block],
    ["main", block],
    ["nav", block],
    ["search", block],
    ["section", block],
    ["summary", block],
    ["tbody", block],
    ["td", block],
    ["tfoot", block],
    ["th", block],
    ["thead", block],
    ["tr", block],
  ];
  return TAGS;
}
