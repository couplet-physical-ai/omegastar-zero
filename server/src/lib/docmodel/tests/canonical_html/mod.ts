// HTML canonicalization helpers: parse5 tokenization, a small DOM, serialization and asserted edits for golden tests.
// Test files share this module and import only the parts they use.
import { expect } from "bun:test";
import { Tokenizer } from "parse5";
import type { Token, TokenHandler } from "parse5";
import { cmpStr } from "../../json.ts";
import { isWhitespace, toAsciiLowercase, trim, utf8 } from "../../rs.ts";

export type Tree = { kind: "El"; el: El } | { kind: "Text"; text: string };

export class El {
  name = "";
  attrs: [string, string][] = [];
  kids: Tree[] = [];

  constructor(name = "", attrs: [string, string][] = [], kids: Tree[] = []) {
    this.name = name;
    this.attrs = attrs;
    this.kids = kids;
  }

  static default(): El {
    return new El();
  }

  attr(name: string): string | undefined {
    const hit = this.attrs.find(([k]) => k === name);
    return hit?.[1];
  }

  hasClass(name: string): boolean {
    const c = this.attr("class");
    return c !== undefined && splitAsciiWhitespace(c).some((x) => x === name);
  }

  /** `El::clone` (deep). */
  clone(): El {
    return new El(
      this.name,
      this.attrs.map(([k, v]) => [k, v]),
      this.kids.map(cloneTree),
    );
  }

  eq(o: El): boolean {
    return (
      this.name === o.name &&
      this.attrs.length === o.attrs.length &&
      this.attrs.every(([k, v], i) => o.attrs[i]?.[0] === k && o.attrs[i]?.[1] === v) &&
      treesEq(this.kids, o.kids)
    );
  }
}

export function cloneTree(t: Tree): Tree {
  return t.kind === "El" ? { kind: "El", el: t.el.clone() } : { kind: "Text", text: t.text };
}

export function treeEq(a: Tree, b: Tree): boolean {
  if (a.kind === "Text") return b.kind === "Text" && a.text === b.text;
  return b.kind === "El" && a.el.eq(b.el);
}

export function treesEq(a: readonly Tree[], b: readonly Tree[]): boolean {
  return a.length === b.length && a.every((t, i) => treeEq(t, b[i] as Tree));
}

/** Rust `{:?}` of a tree, for messages. */
export function treeDebug(t: Tree): string {
  return t.kind === "Text" ? `Text(${JSON.stringify(t.text)})` : `El(${htmlOf(t.el)})`;
}

/** `str::split_ascii_whitespace`. */
export function splitAsciiWhitespace(s: string): string[] {
  return s.split(/[ \t\n\f\r]+/).filter((x) => x !== "");
}

/** `str::split_whitespace` (Unicode `White_Space`). */
export function splitWhitespace(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (const c of s) {
    if (isWhitespace(c)) {
      if (cur !== "") out.push(cur);
      cur = "";
    } else {
      cur += c;
    }
  }
  if (cur !== "") out.push(cur);
  return out;
}

export const VOID: readonly string[] = [
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
];

/** Runs the tokenizer alone (no tree builder: it never leaves the data state on its own, as html5ever's). */
const noop = (): void => {};

export function tokenize(html: string, sink: Partial<TokenHandler>): void {
  const handler: TokenHandler = {
    onComment: sink.onComment ?? noop,
    onDoctype: sink.onDoctype ?? noop,
    onStartTag: sink.onStartTag ?? noop,
    onEndTag: sink.onEndTag ?? noop,
    onEof: sink.onEof ?? noop,
    onCharacter: sink.onCharacter ?? noop,
    onNullCharacter: sink.onNullCharacter ?? noop,
    onWhitespaceCharacter: sink.onWhitespaceCharacter ?? noop,
  };
  const tok = new Tokenizer({}, handler);
  tok.write(html, true);
}

function push(stack: El[], node: Tree): void {
  const top = stack[stack.length - 1];
  if (top === undefined) return;
  const last = top.kids[top.kids.length - 1];
  if (last !== undefined && last.kind === "Text" && node.kind === "Text") {
    last.text += node.text;
  } else {
    top.kids.push(node);
  }
}

function close(stack: El[], name: string): void {
  let open = -1;
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i]?.name === name) {
      open = i;
      break;
    }
  }
  if (open < 0) throw new Error(`</${name}> closes nothing`);
  while (stack.length > Math.max(open, 1)) {
    const done = stack.pop() ?? El.default();
    push(stack, { kind: "El", el: done });
  }
}

/** Both inputs are well-formed serializer output; the root is a nameless element holding the top-level nodes. */
export function parse(html: string): El {
  const stack: El[] = [El.default()];
  const text = (t: Token.CharacterToken): void => push(stack, { kind: "Text", text: t.chars });
  tokenize(html, {
    onStartTag(t) {
      const el = new El(
        t.tagName,
        t.attrs.map((a) => [a.name, a.value]),
        [],
      );
      if (VOID.includes(el.name)) push(stack, { kind: "El", el });
      else stack.push(el);
    },
    onEndTag(t) {
      close(stack, t.tagName);
    },
    onCharacter: text,
    onWhitespaceCharacter: text,
  });
  expect(stack.length, `unclosed elements: ${JSON.stringify(stack.map((e) => e.name))}`).toBe(1);
  return stack.pop() ?? El.default();
}

const DROP_ATTRS: readonly string[] = [
  "as",
  "contenteditable",
  "spellcheck",
  "translate",
  "draggable",
  "data-static",
  "data-node-view-wrapper",
  "data-node-view-content",
  "data-node-view-content-react",
];
const DROP_CLASSES: readonly string[] = ["react-renderer", "tiptap", "ProseMirror"];

function cmpPair(a: [string, string], b: [string, string]): number {
  return cmpStr(a[0], b[0]) || cmpStr(a[1], b[1]);
}

export function canonicalize(el: El): El {
  const actions = el.hasClass("os-code-actions");
  const kids: Tree[] = [];
  for (const k of el.kids) {
    const c = canonicalKid(k, actions);
    if (c !== undefined) kids.push(c);
  }
  const attrs: [string, string][] = [];
  for (const [k, v] of el.attrs) {
    const c = canonicalAttr(k, v);
    if (c !== undefined) attrs.push([k, c]);
  }
  attrs.sort(cmpPair);
  return new El(el.name, attrs, kids);
}

/** `img.ProseMirror-separator`, `svg` and `.os-code-actions > button` go with their subtree. */
function canonicalKid(kid: Tree, inActions: boolean): Tree | undefined {
  if (kid.kind !== "El") return kid;
  const e = kid.el;
  const separator = e.name === "img" && e.hasClass("ProseMirror-separator");
  const dropped = separator || e.name === "svg" || (inActions && e.name === "button");
  return dropped ? undefined : { kind: "El", el: canonicalize(e) };
}

function canonicalAttr(name: string, value: string): string | undefined {
  if (DROP_ATTRS.includes(name)) return undefined;
  let out: string;
  if (name === "class") {
    const classes = splitWhitespace(value).filter((c) => !DROP_CLASSES.includes(c));
    classes.sort(cmpStr);
    out = classes.join(" ");
  } else if (name === "style") {
    out = canonicalStyle(value);
  } else {
    return value;
  }
  return out !== "" ? out : undefined;
}

function canonicalStyle(css: string): string {
  const decls: [string, string][] = [];
  for (const d of css.split(";")) {
    const at = d.indexOf(":");
    if (at < 0) continue;
    const k = toAsciiLowercase(trim(d.slice(0, at)));
    const v = splitWhitespace(d.slice(at + 1)).join(" ");
    if (k !== "" && k !== "white-space") decls.push([k, v]);
  }
  decls.sort(cmpPair);
  return decls.map(([k, v]) => `${k}: ${v}`).join("; ");
}

/** Rust `serialize(el, &mut out)`: the kids of `el` as HTML (returned instead of appended). */
export function serialize(el: El): string {
  const out: string[] = [];
  serializeInto(el, out);
  return out.join("");
}

function serializeInto(el: El, out: string[]): void {
  for (const kid of el.kids) {
    if (kid.kind === "Text") out.push(escape(kid.text, false));
    else serializeEl(kid.el, out);
  }
}

function serializeEl(e: El, out: string[]): void {
  out.push("<", e.name);
  for (const [k, v] of e.attrs) out.push(` ${k}="${escape(v, true)}"`);
  out.push(">");
  if (!VOID.includes(e.name)) {
    serializeInto(e, out);
    out.push(`</${e.name}>`);
  }
}

function escape(s: string, attr: boolean): string {
  const t = s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return attr ? t.replaceAll('"', "&quot;") : t;
}

export function htmlOf(el: El): string {
  const out: string[] = [];
  serializeEl(el, out);
  return out.join("");
}

/** The canonical form of an HTML string (`canonicalize()` of `canonical.ts`). */
export function canonical(html: string): string {
  return serialize(canonicalize(parse(html)));
}

export function find(el: El, what: string, pred: (e: El) => boolean): El {
  const hit = findOpt(el, pred);
  if (hit === undefined) throw new Error(`server HTML has no ${what}`);
  return hit;
}

export function findOpt(el: El, pred: (e: El) => boolean): El | undefined {
  if (pred(el)) return el;
  for (const k of el.kids) {
    if (k.kind === "El") {
      const hit = findOpt(k.el, pred);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

/** Every element matching `pred`, in document order (not descending into a match). */
export function findAll(el: El, pred: (e: El) => boolean, out: El[]): void {
  for (const kid of el.kids) {
    if (kid.kind !== "El") continue;
    if (pred(kid.el)) out.push(kid.el);
    else findAll(kid.el, pred, out);
  }
}

export function cls(c: string): (e: El) => boolean {
  return (e: El) => e.hasClass(c);
}
/** Rust `class(c)` (`class` is a reserved word here). */
export { cls as class };

/** The server writes `name="value"`; the client does not have the attribute. */
export function extraAttr(el: El, name: string, value: string): void {
  const at = el.attrs.findIndex(([k]) => k === name);
  const found = at >= 0 ? el.attrs.splice(at, 1)[0]?.[1] : undefined;
  expect(found, `server ${name} on <${el.name}>`).toBe(value);
}

export function swapAttr(el: El, name: string, server: string, client: string): void {
  const slot = el.attrs.find(([k]) => k === name);
  if (slot === undefined) throw new Error(`server <${el.name}> has no ${name}`);
  expect(slot[1], `server ${name} on <${el.name}>`).toBe(server);
  slot[1] = client;
}

export function swapText(el: El, server: string, client: string): void {
  expect(el.kids.map(treeDebug), `server text of <${el.name}>`).toEqual([treeDebug({ kind: "Text", text: server })]);
  el.kids = [{ kind: "Text", text: client }];
}

/** The server's element (exactly `server` in canonical form) stands where the client has `client`. */
export function swapEl(el: El, server: string, client: El): void {
  expect(htmlOf(el), "server markup").toBe(server);
  const c = client.clone();
  el.name = c.name;
  el.attrs = c.attrs;
  el.kids = c.kids;
}

export function goldenEl(golden: El, pred: (e: El) => boolean): El {
  const g = golden.clone();
  return find(g, "golden element", pred).clone();
}

/** The largest char boundary `<= at` in `bytes` (`str::floor_char_boundary`). */
function floorCharBoundary(bytes: Uint8Array, at: number): number {
  if (at >= bytes.length) return bytes.length;
  let i = at;
  while (i > 0 && ((bytes[i] as number) & 0xc0) === 0x80) i--;
  return i;
}

export function firstDifference(a: string, b: string): string {
  const ab = utf8(a);
  const bb = utf8(b);
  let at = 0;
  while (at < ab.length && at < bb.length && ab[at] === bb[at]) at++;
  const from = floorCharBoundary(ab, Math.max(at - 160, 0));
  const dec = new TextDecoder();
  const ctx = (s: Uint8Array): string =>
    dec.decode(s.subarray(Math.min(from, s.length), floorCharBoundary(s, Math.min(at + 160, s.length))));
  return `first difference at byte ${at}:\n server: ${ctx(ab)}\n golden: ${ctx(bb)}`;
}

/** Rust `str::lines`: split on `\n`, a trailing `\r` dropped, no final empty line. */
function lines(s: string): string[] {
  if (s === "") return [];
  const out = s.split("\n");
  if (out[out.length - 1] === "") out.pop();
  return out.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

/** CANONICAL.md, "Values the server may differ on": the first cell of each row, in order. */
export function canonicalRows(canonicalMd: string): string[] {
  const table = canonicalMd.split("## Values the server may differ on")[1] ?? "";
  const all = lines(table);
  let i = 0;
  while (i < all.length && !(all[i] as string).startsWith("|")) i++;
  const rows: string[] = [];
  while (i < all.length && (all[i] as string).startsWith("|")) rows.push(all[i++] as string);
  return rows
    .slice(2)
    .map((l) => l.split("|")[1])
    .filter((c): c is string => c !== undefined)
    .map((c) => trim(c));
}
