// Code-like blocks (code, math, diagram) as fences or `$$` lines, and plain images as `![alt](src "caption")`.
import type { Node } from "../../model.ts";
import { trim } from "../../rs.ts";
import * as escape from "./escape.ts";
import * as inert from "./inert.ts";
import * as marks from "./marks.ts";

export function code(n: Node): string[] {
  const parts: string[] = [];
  for (const t of n.content) if (t.text !== undefined) parts.push(t.text);
  const text = parts.join("");
  switch (n.type) {
    case "diagram":
      return fenced("mermaid", text);
    case "mathBlock":
      return dollarSafe(text) ? ["$$", text, "$$"] : fenced("math", text);
    default: {
      const lang = n.attrStr("language");
      return fenced(lang !== undefined && infoOk(lang) ? lang : "", text);
    }
  }
}

/** A language the schema pattern allows (anything else could end the info string or the fence). */
function infoOk(lang: string): boolean {
  return /^[A-Za-z0-9_+#.-]*$/.test(lang);
}

/** One line of LaTeX that a `$$` paragraph keeps verbatim. It reads as plain text without math support. */
function dollarSafe(t: string): boolean {
  const c = t.charAt(0);
  const startsBlock = c !== "" && ("#>-+*=_~`|<:[".includes(c) || (c >= "0" && c <= "9"));
  const oneLine = t !== "" && trim(t) === t && !/[$\n\r]/.test(t);
  return oneLine && !startsBlock && balanced(t) && inert.plainMath(t);
}

/** pulldown-cmark reads `$$…$$` as math only around balanced braces (escaped braces: use a fence to be sure). */
function balanced(t: string): boolean {
  let depth = 0;
  let opens = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t.charAt(i);
    if (c === "{") {
      depth += 1;
      opens += 1;
    } else if (c === "}") {
      if (depth === 0) return false;
      depth -= 1;
    }
  }
  return depth === 0 && !t.includes("\\{") && !t.includes("\\}") && opens <= 25;
}

function fenced(info: string, text: string): string[] {
  let longest = 0;
  let cur = 0;
  for (let i = 0; i < text.length; i++) {
    cur = text.charCodeAt(i) === 0x60 ? cur + 1 : 0;
    if (cur > longest) longest = cur;
  }
  const fence = "`".repeat(Math.max(longest + 1, 3));
  const out = [`${fence}${info}`];
  if (text !== "") out.push(...text.split("\n"));
  out.push(fence);
  return out;
}

export function imageMd(alt: string, src: string, caption: string | undefined): string {
  const esc = new escape.Esc(true);
  const altOut = escape.text(alt, new escape.Place({ link: true }), esc);
  const srcOut = marks.dest(src);
  const t = caption !== undefined ? ` "${title(caption)}"` : "";
  return `![${altOut}](${srcOut}${t})`;
}

/** A link title: `"`, `\`, a tag-like `<` and an entity-like `&` escaped (titles decode both escapes and entities). */
function title(c: string): string {
  const chars = Array.from(c);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] as string;
    let special: boolean;
    switch (ch) {
      case '"':
      case "\\":
        special = true;
        break;
      case "<": {
        const n = chars[i + 1];
        special = n !== undefined && escape.tagStart(n);
        break;
      }
      case "&":
        special = escape.entityLike(chars, i + 1);
        break;
      default:
        special = false;
    }
    if (special) out.push("\\");
    out.push(ch);
  }
  return out.join("");
}
