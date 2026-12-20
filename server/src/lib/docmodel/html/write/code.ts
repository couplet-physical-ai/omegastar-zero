// Code blocks as the editor's `CodeBlockView`: head (title, language label, the emptied actions span), body
// (`pre > code > div`) and one line-number span per line.
import { attrOk } from "../../attrs.ts";
import * as json from "../../json.ts";
import type { Node } from "../../model.ts";
import { TRAILING_BREAK } from "./inline.ts";
import type { W } from "./mod.ts";

export function codeBlock(w: W, n: Node): void {
  const flag = (k: string): boolean => json.asBool(json.get(n.attrs, k)) ?? false;
  const wrap = flag("wrap");
  const lines = flag("lineNumbers");
  const cls = !wrap
    ? lines
      ? "os-code has-lines"
      : "os-code"
    : lines
      ? "os-code is-wrap has-lines"
      : "os-code is-wrap";
  const language = checkedLanguage(n);
  const text = n.plainText();
  w.view("div", n, "div", cls);
  if (lines) {
    w.attr("style", `--os-ln:${Math.max(String(countLines(text)).length, 2)}`);
  }
  w.attrOpt("data-language", language);
  w.blockId(n);
  const t = n.attrStr("title");
  const title = t !== undefined && t !== "" ? t : undefined;
  w.dataAttrs(n, title !== undefined ? CODE_SKIP_TITLED : CODE_SKIP);
  codeHead(w, title, languageLabel(language));
  w.raw('<div class="os-code-body"><pre><code');
  if (language !== undefined) {
    w.attr("class", `language-${language}`);
  }
  w.raw("><div>");
  codeText(w, text);
  w.raw("</div></code></pre>");
  if (lines) {
    lineNumbers(w, text, Wrap.from(wrap));
  }
  w.raw("</div>");
  w.endView("div", "div");
}

/** `text.split('\n').count()`. */
function countLines(text: string): number {
  let n = 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

/**
 * Return the language only if it passes the schema pattern.
 * It becomes one `language-…` class token, not a selector, URL or path.
 */
function checkedLanguage(n: Node): string | undefined {
  const v = json.get(n.attrs, "language");
  if (v === undefined || !attrOk("codeBlock", "language", v)) return undefined;
  return json.asStr(v);
}

/** An empty `title` is not shown (the label stands in), so only it rides as `data-title`. */
const CODE_SKIP: readonly string[] = ["language", "wrap", "lineNumbers"];
const CODE_SKIP_TITLED: readonly string[] = ["language", "wrap", "lineNumbers", "title"];

/** Language ids whose label is not the id capitalised (the editor's `languageLabel`). */
const LANGUAGES: readonly (readonly [string, string])[] = [
  ["cpp", "C++"],
  ["csharp", "C#"],
  ["cmake", "CMake"],
  ["graphql", "GraphQL"],
  ["javascript", "JavaScript"],
  ["latex", "LaTeX"],
  ["matlab", "MATLAB"],
  ["objectivec", "Objective-C"],
  ["ocaml", "OCaml"],
  ["powershell", "PowerShell"],
  ["protobuf", "Protocol Buffers"],
  ["shell", "Shell session"],
  ["typescript", "TypeScript"],
  ["x86asm", "x86 Assembly"],
];
const UPPER: readonly string[] = ["css", "html", "ini", "json", "php", "scss", "sql", "toml", "vhdl", "xml", "yaml"];

function languageLabel(id: string | undefined): string {
  if (id === undefined || id === "") {
    return "Plain text";
  }
  const hit = LANGUAGES.find(([k]) => k === id);
  if (hit !== undefined) {
    return hit[1];
  }
  if (UPPER.includes(id)) {
    return id.toUpperCase();
  }
  const first = id.codePointAt(0) as number;
  const c = String.fromCodePoint(first);
  return c.toUpperCase() + id.slice(c.length);
}

/** `div.os-code-head > span.os-code-title (+ span.os-code-lang) + span.os-code-actions` (its buttons are chrome). */
function codeHead(w: W, title: string | undefined, label: string): void {
  w.raw('><div class="os-code-head"><span class="os-code-title">');
  w.text(title ?? label);
  w.raw("</span>");
  if (title !== undefined) {
    w.raw('<span class="os-code-lang">');
    w.text(label);
    w.raw("</span>");
  }
  w.raw('<span class="os-code-actions"></span></div>');
}

/** Whether a code block wraps its lines. */
type Wrap = "On" | "Off";
const Wrap = {
  On: "On",
  Off: "Off",
  from(b: boolean): Wrap {
    return b ? "On" : "Off";
  },
} as const;

/** One span per line: a space, or the line itself when wrapping (so a wrapped line's number spans its height). */
function lineNumbers(w: W, text: string, wrap: Wrap): void {
  w.raw('<div class="os-code-lines" aria-hidden="true">');
  for (const line of text.split("\n")) {
    w.raw("<span>");
    w.text(wrap === Wrap.On && line !== "" ? line : " ");
    w.raw("</span>");
  }
  w.raw("</div>");
}

/** Code-like text plus `ProseMirror`'s trailing break when it is empty or ends in a newline. */
export function codeText(w: W, text: string): void {
  w.text(text);
  if (text === "" || text.endsWith("\n")) {
    w.raw(TRAILING_BREAK);
  }
}
