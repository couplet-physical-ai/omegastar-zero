// The few inline-style declarations a paste carries meaning in (Google Docs and Word put everything in `style`).
import inlineStyle from "inline-style-parser";
import { isWhitespace, parseF64, parseU32, toAsciiLowercase, trim } from "../rs.ts";

/** Only this much of a style attribute is read. */
const MAX_STYLE = 4096;

export class Style {
  bold: boolean | undefined = undefined;
  italic: boolean | undefined = undefined;
  underline = false;
  strike = false;
  /** `subscript` or `superscript`. */
  script: string | undefined = undefined;
  /** `white-space`: `true` keeps spaces as typed (`pre`, `pre-wrap`), `false` folds them again. */
  preserve: boolean | undefined = undefined;
  align: string | undefined = undefined;
  /** Word's `mso-list: Ignore` (the typed bullet or number of a list paragraph). */
  msoIgnore = false;
  /** Word's `mso-list: l0 level2 lfo1` → 2. */
  msoLevel: number | undefined = undefined;
  /** `width: 120px`. */
  width: number | undefined = undefined;

  static default(): Style {
    return new Style();
  }

  eq(o: Style): boolean {
    return (
      this.bold === o.bold &&
      this.italic === o.italic &&
      this.underline === o.underline &&
      this.strike === o.strike &&
      this.script === o.script &&
      this.preserve === o.preserve &&
      this.align === o.align &&
      this.msoIgnore === o.msoIgnore &&
      this.msoLevel === o.msoLevel &&
      Object.is(this.width, o.width)
    );
  }
}

type Apply = (s: Style, v: string) => void;

const PROPS: readonly (readonly [string, Apply])[] = [
  ["font-weight", weight],
  ["font-style", fontStyle],
  ["text-decoration", decoration],
  ["text-decoration-line", decoration],
  ["vertical-align", vertical],
  ["white-space", whiteSpace],
  ["text-align", align],
  ["mso-list", msoList],
  ["width", width],
];

export function parse(css: string): Style {
  const s = new Style();
  for (const [property, value] of declarations(floorBytes(css, MAX_STYLE))) {
    const prop = toAsciiLowercase(trim(property));
    let v = toAsciiLowercase(trim(value));
    while (v.endsWith("!important")) v = v.slice(0, v.length - "!important".length);
    v = trim(v);
    const hit = PROPS.find(([p]) => p === prop);
    if (hit !== undefined) hit[1](s, v);
  }
  return s;
}

/**
 * Returns a style attribute's `property: value` pairs in order.
 * If `inline-style-parser` stops at a declaration without `:`, parsing resumes after the next `;`.
 */
function declarations(css: string): [string, string][] {
  const out: [string, string][] = [];
  let rest = css;
  while (rest !== "") {
    for (const item of inlineStyle(rest, { silent: true })) {
      if (item.type === "declaration") out.push([item.property, item.value]);
    }
    let stop: number;
    try {
      inlineStyle(rest);
      return out;
    } catch (error) {
      stop = errorOffset(rest, error);
    }
    const semi = rest.indexOf(";", stop);
    if (semi < 0) return out;
    rest = rest.slice(semi + 1);
  }
  return out;
}

/** The offset a parse error points at (it carries a 1-based line and column; lines end at `\n`). */
function errorOffset(text: string, error: unknown): number {
  const { line, column } = error as { line?: number; column?: number };
  let at = 0;
  for (let l = 1; l < (line ?? 1); l++) {
    const nl = text.indexOf("\n", at);
    if (nl < 0) return text.length;
    at = nl + 1;
  }
  return Math.min(at + Math.max((column ?? 1) - 1, 0), text.length);
}

/** `&s[..s.floor_char_boundary(max)]`: the longest prefix of at most `max` UTF-8 bytes ending on a char boundary. */
function floorBytes(s: string, max: number): string {
  let bytes = 0;
  let i = 0;
  while (i < s.length) {
    const c = s.codePointAt(i) as number;
    const n = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    if (bytes + n > max) break;
    bytes += n;
    i += c >= 0x10000 ? 2 : 1;
  }
  return s.slice(0, i);
}

function weight(s: Style, v: string): void {
  if (v === "bold" || v === "bolder") s.bold = true;
  else if (v === "normal" || v === "lighter") s.bold = false;
  else {
    const n = parseF64(v);
    s.bold = n === undefined ? undefined : n >= 600.0;
  }
}

function fontStyle(s: Style, v: string): void {
  s.italic = v.startsWith("italic") || v.startsWith("oblique");
}

function decoration(s: Style, v: string): void {
  s.underline ||= v.includes("underline");
  s.strike ||= v.includes("line-through");
}

function vertical(s: Style, v: string): void {
  s.script = v === "sub" ? "subscript" : v === "super" ? "superscript" : undefined;
}

function whiteSpace(s: Style, v: string): void {
  s.preserve = (v.startsWith("pre") && v !== "pre-line") || v === "break-spaces";
}

function align(s: Style, v: string): void {
  switch (v) {
    case "left":
      s.align = "left";
      break;
    case "center":
      s.align = "center";
      break;
    case "right":
    case "end":
      s.align = "right";
      break;
    case "justify":
      s.align = "justify";
      break;
    default:
      s.align = undefined;
  }
}

function msoList(s: Style, v: string): void {
  if (v === "ignore") {
    s.msoIgnore = true;
    return;
  }
  const word = splitWhitespace(v).find((w) => w.startsWith("level"));
  s.msoLevel = word === undefined ? undefined : parseU32(word.slice("level".length));
}

function width(s: Style, v: string): void {
  if (!v.endsWith("px")) {
    s.width = undefined;
    return;
  }
  const n = parseF64(trim(v.slice(0, v.length - 2)));
  s.width = n !== undefined && Number.isFinite(n) ? n : undefined;
}

/** `str::split_whitespace` (Unicode `White_Space`). */
function splitWhitespace(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (const c of s) {
    if (isWhitespace(c)) {
      if (cur !== "") out.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur !== "") out.push(cur);
  return out;
}
