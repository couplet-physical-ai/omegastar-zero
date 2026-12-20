// The inline HTML tags the dialect reads as marks: `<u>`, `<sub>`, `<sup>`, `<mark>`, `<span data-color>`,
// `<strong>`/`<b>`, `<em>`/`<i>`, `<s>`/`<del>` and `<br>`; every other tag is literal text.
import { Mark } from "../../model.ts";
import { isWhitespace, toAsciiLowercase, trim, trimStart } from "../../rs.ts";
import { schema } from "../../schema.ts";

/** Inline HTML the dialect understands. */
export type Tag = { kind: "Open"; mark: Mark } | { kind: "Close"; markKind: string } | { kind: "Br" };

/** Whitelisted tags → mark (`mark` and `span` take `data-color`). */
const TAGS: readonly (readonly [string, string])[] = [
  ["u", "underline"],
  ["sub", "subscript"],
  ["sup", "superscript"],
  ["mark", "highlight"],
  ["span", "textColor"],
  ["strong", "bold"],
  ["b", "bold"],
  ["em", "italic"],
  ["i", "italic"],
  ["s", "strike"],
  ["del", "strike"],
];

/** Parses a whitelisted tag: `<u>`, `</u>`, `<mark data-color="blue">`, `<br/>`, ... */
export function tag(s: string): Tag | undefined {
  const t = trim(s);
  if (!t.startsWith("<")) return undefined;
  const a = t.slice(1);
  if (!a.endsWith(">")) return undefined;
  const inner = a.slice(0, -1);
  if (inner.startsWith("/")) {
    const kind = tagMark(trim(inner.slice(1)));
    return kind === undefined ? undefined : { kind: "Close", markKind: kind };
  }
  let end = inner.length;
  while (end > 0 && inner.charCodeAt(end - 1) === 0x2f) end--;
  const body = trim(inner.slice(0, end));
  const [name, attrs] = splitWhitespace(body);
  if (eqIgnoreAsciiCase(name, "br") && attrs === "") return { kind: "Br" };
  const kind = tagMark(name);
  if (kind === undefined) return undefined;
  const color = dataColor(trim(attrs));
  if (color === undefined) return undefined;
  const mark = colored(kind, color);
  return mark === undefined ? undefined : { kind: "Open", mark };
}

/** `s.split_once(char::is_whitespace).unwrap_or((s, ""))`. */
function splitWhitespace(s: string): [string, string] {
  for (const c of s) {
    if (isWhitespace(c)) {
      // `for…of` yields whole code points; find this one's offset.
      const i = indexOfCodePoint(s, c);
      return [s.slice(0, i), s.slice(i + c.length)];
    }
  }
  return [s, ""];
}

function indexOfCodePoint(s: string, c: string): number {
  // Whitespace code points are all in the BMP, so a plain search finds the first one.
  return s.indexOf(c);
}

function eqIgnoreAsciiCase(a: string, b: string): boolean {
  return a.length === b.length && toAsciiLowercase(a) === toAsciiLowercase(b);
}

/** The mark for an opening tag: `mark` may and `span` must carry a valid `data-color`; other tags carry none. */
function colored(kind: string, color: string | null): Mark | undefined {
  const mark = Mark.new(kind);
  if ((kind === "highlight" || kind === "textColor") && color !== null && colorOk(kind, color)) {
    mark.attrs.color = color;
  } else if (kind === "textColor" || color !== null) {
    return undefined;
  }
  return mark;
}

/** `c` is in the mark's colour enum. */
export function colorOk(mark: string, c: string): boolean {
  const spec = schema().mark(mark)?.[1].attrs.find((a) => a.name === "color");
  return spec !== undefined && spec.values.some((v) => v === c);
}

function tagMark(name: string): string | undefined {
  return TAGS.find(([t]) => eqIgnoreAsciiCase(t, name))?.[1];
}

/** `null` without attributes, a colour for exactly `data-color=...`, else `undefined`. */
function dataColor(attrs: string): string | null | undefined {
  if (attrs === "") return null;
  if (!attrs.startsWith("data-color")) return undefined;
  const a = trimStart(attrs.slice("data-color".length));
  if (!a.startsWith("=")) return undefined;
  let v = trim(a.slice(1));
  let i = 0;
  let j = v.length;
  while (i < j && (v.charCodeAt(i) === 0x22 || v.charCodeAt(i) === 0x27)) i++;
  while (j > i && (v.charCodeAt(j - 1) === 0x22 || v.charCodeAt(j - 1) === 0x27)) j--;
  v = v.slice(i, j);
  const ok = v !== "" && /^[a-z]+$/u.test(v);
  return ok ? v : undefined;
}
