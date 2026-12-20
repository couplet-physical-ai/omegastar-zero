// One mark span: `**…**`/`_…_`/`~~…~~` when the delimiters can open and close there, else the HTML tag.
import * as json from "../../json.ts";
import type { Mark } from "../../model.ts";
import { utf8Len } from "../../rs.ts";
import { canClose, canOpen } from "./escape.ts";

const TAGS: readonly (readonly [string, string])[] = [
  ["underline", "u"],
  ["subscript", "sub"],
  ["superscript", "sup"],
];

/** What an italic span sits next to. */
export type Near = "Bold" | "Plain";
export const Near = {
  Bold: "Bold",
  Plain: "Plain",
  from(b: boolean): Near {
    return b ? "Bold" : "Plain";
  },
} as const;

/** The first code point of `s`. */
export function firstChar(s: string): string | undefined {
  if (s.length === 0) return undefined;
  return String.fromCodePoint(s.codePointAt(0) as number);
}

/** The last code point of `s`. */
export function lastChar(s: string): string | undefined {
  const n = s.length;
  if (n === 0) return undefined;
  const lo = s.charCodeAt(n - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && n >= 2) {
    const hi = s.charCodeAt(n - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return s.slice(n - 2);
  }
  return s.slice(n - 1);
}

/** `inner` wrapped in mark `m`; `prev`/`next` are the neighbouring output characters (`undefined` at a line edge). */
export function span(
  m: Mark,
  inner: string,
  prev: string | undefined,
  next: string | undefined,
  boldNear: Near,
): string {
  const around = new Around(prev, next, firstChar(inner), lastChar(inner));
  switch (m.type) {
    case "bold":
      return around.pick(["**", "__"], "strong", inner);
    case "italic":
      return around.pick(boldNear === Near.Bold ? ["_"] : ["_", "*"], "em", inner);
    case "strike":
      return around.pick(["~~"], "s", inner);
    case "link":
      return link(m, inner);
    default:
      return tagged(m, inner);
  }
}

/**
 * Some marks have only an HTML form. Highlight defaults to yellow, so it needs no `data-color`.
 * Other colors use a lowercase palette word; invalid values are omitted.
 */
function tagged(m: Mark, inner: string): string {
  const raw = json.asStr(json.get(m.attrs, "color"));
  const color = raw !== undefined && /^[a-z]+$/.test(raw) ? raw : undefined;
  let tag: string;
  let c: string | undefined;
  if (m.type === "highlight") {
    tag = "mark";
    c = color !== "yellow" ? color : undefined;
  } else if (m.type === "textColor") {
    tag = "span";
    c = color;
  } else {
    const hit = TAGS.find(([k]) => k === m.type);
    if (hit === undefined) return inner;
    tag = hit[1];
    c = undefined;
  }
  return c !== undefined ? `<${tag} data-color="${c}">${inner}</${tag}>` : `<${tag}>${inner}</${tag}>`;
}

class Around {
  constructor(
    readonly prev: string | undefined,
    readonly next: string | undefined,
    readonly first: string | undefined,
    readonly last: string | undefined,
  ) {}

  pick(delims: readonly string[], tag: string, inner: string): string {
    const d = delims.find((x) => this.fits(x));
    return d !== undefined ? `${d}${inner}${d}` : `<${tag}>${inner}</${tag}>`;
  }

  /** The run opens before `first` and closes after `last`, and touches no character of its own kind. */
  fits(d: string): boolean {
    const c = d.charAt(0);
    if (c === "") return false;
    const { first, last } = this;
    if (first === undefined || last === undefined) return false;
    if (this.prev === c || this.next === c || first === c || last === c) return false;
    const rule = c === "~" ? "*" : c;
    const prev = this.prev ?? " ";
    const next = this.next ?? " ";
    return canOpen(rule, d.length, prev, first) && canClose(rule, d.length, last, next);
  }
}

/** `[text](href)`. */
function link(m: Mark, inner: string): string {
  const href = json.asStr(json.get(m.attrs, "href"));
  return href !== undefined ? `[${inner}](${dest(href)})` : inner;
}

/** A link destination with parentheses, angle brackets and entity-like `&` escaped. */
export function dest(href: string): string {
  const out: string[] = [];
  for (let i = 0; i < href.length; i++) {
    const c = href.charAt(i);
    let entity = false;
    if (c === "&") {
      // The first `;` at byte offset `e` from the `&`, with 1 < e < 34 (34 bytes span at most 34 UTF-16 units).
      const window = href.slice(i, i + 34);
      const j = window.indexOf(";");
      if (j !== -1) {
        const e = utf8Len(window.slice(0, j));
        entity = e > 1 && e < 34;
      }
    }
    if (c === "(" || c === ")" || c === "<" || c === ">" || entity) out.push("\\");
    out.push(c);
  }
  return out.join("");
}
