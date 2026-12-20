// Directive output: inline atoms, leaf blocks, container fences and block-id comments.
import type { Json } from "../../json.ts";
import * as json from "../../json.ts";
import { mentionPersonId } from "../../mentions.ts";
import type { Node } from "../../model.ts";
import { trim } from "../../rs.ts";
import { AttrType, schema } from "../../schema.ts";
import type { AttrSpec } from "../../schema.ts";
import type { PageTitle } from "../mod.ts";
import { aliasOut, hidden, labelAttr } from "../read/mod.ts";
import { CONTAINERS, INLINES, LEAVES, nameOf } from "../syntax.ts";
import { AttrValue, attr, label, plainMath } from "./inert.ts";

/** Attrs written even when they hold their default. */
const ALWAYS: readonly (readonly [string, string])[] = [
  ["toc", "minLevel"],
  ["toc", "maxLevel"],
  ["panel", "kind"],
];

/** Attrs derived on read, never written. */
const SKIP: readonly (readonly [string, string])[] = [["embed", "provider"]];

/** An attr value as directive text (`undefined` for null). */
export function valueStr(v: Json): string | undefined {
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (json.isNumber(v)) return json.numberToString(v);
  if (Array.isArray(v)) {
    const parts: string[] = [];
    for (const x of v) {
      const s = valueStr(x);
      if (s !== undefined) parts.push(s);
    }
    return parts.join(",");
  }
  return undefined;
}

function listed(table: readonly (readonly [string, string])[], kind: string, name: string): boolean {
  return table.some(([k, a]) => k === kind && a === name);
}

function shown(n: Node, a: AttrSpec): string | undefined {
  const v = json.get(n.attrs, a.name);
  if (v === undefined) return undefined;
  let skip = a.name === "blockId" || a.stripOnWrite || labelAttr(n.type) === a.name;
  skip = skip || listed(SKIP, n.type, a.name);
  const isDefault = json.eq(v, a.default) && !listed(ALWAYS, n.type, a.name);
  if (skip || isDefault) return undefined;
  const alias = aliasOut(n.type, a.name);
  const value = valueStr(v);
  if (value === undefined) return undefined;
  return attr(alias === "" ? a.name : alias, value, AttrValue.from(a.kind === AttrType.Url));
}

/** `{k=v ...}` in schema order without blockId, the label attr, nulls and defaults (empty when nothing is left). */
export function attrs(n: Node): string {
  const spec = schema().node(n.type);
  if (spec === undefined) return "";
  const parts: string[] = [];
  for (const a of spec[1].attrs) {
    const s = shown(n, a);
    if (s !== undefined) parts.push(s);
  }
  return parts.length === 0 ? "" : `{${parts.join(" ")}}`;
}

/** An inline atom: `:mention[Ana]{id=…}`, `:page[]{id=…}`, `:mention[]` (nothing else to say), `$x^2$`, ... */
export function inline(n: Node, pageTitle: PageTitle | undefined): string {
  const attrStr = (k: string): string => n.attrStr(k) ?? "";
  switch (n.type) {
    case "math":
      return math(attrStr("latex"));
    case "pageLink": {
      const title = (pageTitle !== undefined ? pageTitle(attrStr("pageId")) : undefined) ?? "";
      return `:page${label(title)}${attrs(n)}`;
    }
    default: {
      if (n.type === "mention") {
        const link = mentionLink(n);
        if (link !== undefined) return link;
      }
      const kind = n.type;
      const name = nameOf(INLINES, kind);
      if (name === undefined) return "";
      const la = labelAttr(kind);
      const value = la !== undefined ? n.attrStr(la) : undefined;
      let text = value !== undefined ? label(value) : "";
      const a = attrs(n);
      if (text === "" && a === "") text = "[]";
      return `:${name}${text}${a}`;
    }
  }
}

/**
 * `@[Label](person:<uuid>)` for a mention with a person id and a one-line label (the shared mention markup), else
 * `undefined` (the directive keeps the rest).
 */
function mentionLink(n: Node): string | undefined {
  const id = mentionPersonId(n);
  if (id === undefined) return undefined;
  const name = n.attrStr("label");
  if (name === undefined) return undefined;
  if (trim(name) === "" || name.includes("\n") || name.includes("\r")) return undefined;
  return `@${label(name)}(person:${id})`;
}

/**
 * `$latex$` when pulldown-cmark reads it back unchanged and a renderer without math reads it as plain text, else
 * `:math{latex="…"}`.
 */
function math(latex: string): string {
  const edges = trim(latex) === latex && !latex.endsWith("\\");
  const plain = latex !== "" && edges && !/[$\n\r]/.test(latex) && bracesBalanced(latex);
  if (plain && plainMath(latex)) return `$${latex}$`;
  return `:math{${attr("latex", latex, AttrValue.Plain)}}`;
}

/** Balanced as the reader counts them: a backslash escapes the next character (`\{}` is unbalanced, `\{x\}` is not). */
function bracesBalanced(s: string): boolean {
  let depth = 0;
  let escaped = false;
  for (const c of s) {
    if (!escaped && c === "{") depth += 1;
    else if (!escaped && c === "}") depth -= 1;
    escaped = !escaped && c === "\\";
    if (depth < 0) return false;
  }
  return depth === 0;
}

/** A leaf block directive line (`::toc{…}`), or `undefined` for nodes that are not leaf directives. */
export function leaf(n: Node): string | undefined {
  const name = nameOf(LEAVES, n.type);
  if (name === undefined) return undefined;
  return `::${name}${attrs(n)}`;
}

/** An opening fence: `:::panel{kind=warning}` with `colons` colons. */
export function fence(n: Node, colons: number): string {
  const name = nameOf(CONTAINERS, n.type) ?? "panel";
  return `${":".repeat(colons)}${name}${attrs(n)}`;
}

/** Hidden attrs of `n` that differ from their default, as comment pairs (`textAlign` is `align`). */
export function hiddenPairs(n: Node): [string, string][] {
  const spec = schema().node(n.type);
  if (spec === undefined) return [];
  const out: [string, string][] = [];
  for (const name of hidden(n.type)) {
    const a = spec[1].attr(name);
    if (a === undefined) continue;
    const v = json.get(n.attrs, name);
    if (v === undefined || json.eq(v, a.default)) continue;
    const key = name === "textAlign" ? "align" : name;
    const s = valueStr(v);
    if (s !== undefined) out.push([key, s]);
  }
  return out;
}

/** A comment that changes nothing, written before text that must not start a line. */
export const NOOP = "<!-- indent=0 -->";

/** `<!-- b:ID b:ID2 key=value -->`, or `undefined` when there is nothing to carry. */
export function comment(ids: readonly string[], pairs: readonly (readonly [string, string])[]): string | undefined {
  if (ids.length === 0 && pairs.length === 0) return undefined;
  const out: string[] = ["<!--"];
  for (const id of ids) out.push(" b:", id);
  for (const [k, v] of pairs) out.push(" ", attr(k, v, AttrValue.Plain));
  out.push(" -->");
  return out.join("");
}
