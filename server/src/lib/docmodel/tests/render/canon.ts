// `canonical.ts` (contract/docs/schema/CANONICAL.md), copied from `tests/html_golden.rs`: a small DOM from an HTML
// tokenizer (parse5's `Tokenizer` in place of html5ever's, no tree builder), canonicalization (internals dropped,
// attributes and classes sorted), serialization.
import { Tokenizer } from "parse5";
import type { Token, TokenHandler } from "parse5";
import { cmpStr } from "../../json.ts";
import { isWhitespace, toAsciiLowercase, trim } from "../../rs.ts";

type Tree = { kind: "El"; el: El } | { kind: "Text"; text: string };

interface El {
  name: string;
  attrs: [string, string][];
  kids: Tree[];
}

function emptyEl(): El {
  return { name: "", attrs: [], kids: [] };
}

const VOID = ["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"];
const DROP_ATTRS = [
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
const DROP_CLASSES = ["react-renderer", "tiptap", "ProseMirror"];

class Builder implements TokenHandler {
  readonly stack: El[] = [emptyEl()];

  onStartTag(t: Token.TagToken): void {
    const el: El = { name: t.tagName, attrs: t.attrs.map((a) => [a.name, a.value]), kids: [] };
    if (VOID.includes(el.name)) {
      push(this.stack, { kind: "El", el });
    } else {
      this.stack.push(el);
    }
  }

  onEndTag(t: Token.TagToken): void {
    close(this.stack, t.tagName);
  }

  onCharacter(t: Token.CharacterToken): void {
    push(this.stack, { kind: "Text", text: t.chars });
  }

  onWhitespaceCharacter(t: Token.CharacterToken): void {
    push(this.stack, { kind: "Text", text: t.chars });
  }

  onNullCharacter(): void {}
  onComment(): void {}
  onDoctype(): void {}
  onEof(): void {}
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
    if ((stack[i] as El).name === name) {
      open = i;
      break;
    }
  }
  if (open < 0) throw new Error(`</${name}> closes nothing`);
  while (stack.length > Math.max(open, 1)) {
    const done = stack.pop() ?? emptyEl();
    push(stack, { kind: "El", el: done });
  }
}

function parse(html: string): El {
  const sink = new Builder();
  const tok = new Tokenizer({}, sink);
  tok.write(html, true);
  const stack = sink.stack;
  if (stack.length !== 1) {
    throw new Error(`unclosed elements: ${JSON.stringify(stack.map((e) => e.name))}`);
  }
  return stack.pop() ?? emptyEl();
}

/** `str::split_ascii_whitespace`. */
function splitAsciiWhitespace(s: string): string[] {
  return s.split(/[\t\n\f\r ]+/).filter((x) => x !== "");
}

/** `str::split_whitespace` (Unicode `White_Space`). */
function splitWhitespace(s: string): string[] {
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

function cmpPair(a: [string, string], b: [string, string]): number {
  return cmpStr(a[0], b[0]) || cmpStr(a[1], b[1]);
}

function hasClass(el: El, cls: string): boolean {
  const found = el.attrs.find(([k]) => k === "class");
  return found !== undefined && splitAsciiWhitespace(found[1]).some((x) => x === cls);
}

function canonicalize(el: El): El {
  const actions = hasClass(el, "os-code-actions");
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
  return { name: el.name, attrs, kids };
}

function canonicalKid(kid: Tree, inActions: boolean): Tree | undefined {
  if (kid.kind !== "El") return kid;
  const e = kid.el;
  const separator = e.name === "img" && hasClass(e, "ProseMirror-separator");
  const dropped = separator || e.name === "svg" || (inActions && e.name === "button");
  return dropped ? undefined : { kind: "El", el: canonicalize(e) };
}

function canonicalAttr(name: string, value: string): string | undefined {
  if (DROP_ATTRS.includes(name)) return undefined;
  let out: string;
  if (name === "class") {
    const cls = splitWhitespace(value).filter((c) => !DROP_CLASSES.includes(c));
    cls.sort(cmpStr);
    out = cls.join(" ");
  } else if (name === "style") {
    out = canonicalStyle(value);
  } else {
    return value;
  }
  return out === "" ? undefined : out;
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

function serialize(el: El, out: string[]): void {
  for (const kid of el.kids) {
    if (kid.kind === "Text") out.push(escape(kid.text, false));
    else serializeEl(kid.el, out);
  }
}

function serializeEl(e: El, out: string[]): void {
  out.push("<", e.name);
  for (const [k, v] of e.attrs) {
    out.push(` ${k}="${escape(v, true)}"`);
  }
  out.push(">");
  if (!VOID.includes(e.name)) {
    serialize(e, out);
    out.push(`</${e.name}>`);
  }
}

function escape(s: string, attr: boolean): string {
  const t = s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return attr ? t.replaceAll('"', "&quot;") : t;
}

/** `html` in canonical form. */
export function canonical(html: string): string {
  const out: string[] = [];
  serialize(canonicalize(parse(html)), out);
  return out.join("");
}
