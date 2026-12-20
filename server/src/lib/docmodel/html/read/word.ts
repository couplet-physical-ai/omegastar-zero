// Word list paragraphs (`style="mso-list:l0 level2 lfo1"`) regrouped into nested lists. The typed bullet or number
// (`mso-list:Ignore`) only decides bullet vs ordered; numbering restarts at 1.
import type { Dom, El } from "../arena.ts";
import { parse as parseStyle } from "../style.ts";
import * as json from "../../json.ts";
import type { Json } from "../../json.ts";
import { Node } from "../../model.ts";
import { isAsciiAlphanumeric, trim, utf8Len } from "../../rs.ts";
import { findBy } from "./blocks.ts";
import { collapse } from "./flow.ts";
import { LIMIT } from "./mod.ts";

/** Temporary paragraph attr with `{level, ordered}` until the containing flow groups it (repair drops strays). */
export const TAG = "__msoList";

export function tag(dom: Dom, el: El, level: number): Json {
  const marker = findBy(dom, el.id, (e) => {
    const s = e.attr("style");
    return s !== undefined && parseStyle(s).msoIgnore;
  });
  const ordered = marker !== undefined && isOrdered(markerText(dom, marker));
  return { level: Math.min(Math.max(level, 1), 9), ordered };
}

function markerText(dom: Dom, el: El): string {
  const out: string[] = [];
  let bytes = 0;
  const stack = [el.id];
  for (;;) {
    if (bytes >= 64) break;
    const n = stack.pop();
    if (n === undefined) break;
    const t = dom.text(n) ?? "";
    out.push(t);
    bytes += utf8Len(t);
    const ch = dom.children(n);
    for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i] as number);
  }
  return trim(collapse(out.join(""))).replaceAll("\u00a0", "");
}

/** `1.`, `a)`, `(iv)`, `IV.` are numbers; `·`, `o`, `§`, `-` are bullets. */
function isOrdered(marker: string): boolean {
  let m = trim(marker);
  let s = 0;
  while (s < m.length && m.charCodeAt(s) === 0x28) s++;
  m = m.slice(s);
  let e = m.length;
  while (e > 0 && (m.charCodeAt(e - 1) === 0x2e || m.charCodeAt(e - 1) === 0x29)) e--;
  const body = m.slice(0, e);
  if (!(body.length < m.length) || body.length === 0 || utf8Len(body) > 6) return false;
  for (let i = 0; i < body.length; i++) if (!isAsciiAlphanumeric(body.charCodeAt(i))) return false;
  return true;
}

class Open {
  constructor(
    readonly level: number,
    readonly ordered: boolean,
    readonly list: Node,
  ) {}
}

/** Groups consecutive tagged paragraphs of a flow (at `depth`) into nested lists that fit the depth limit. */
export function group(blocks: Node[], depth: number): Node[] {
  if (!blocks.some((b) => json.has(b.attrs, TAG))) return blocks;
  const fits = depth + 3 <= LIMIT ? Math.floor((LIMIT - depth - 3) / 2) + 1 : undefined;
  const out: Node[] = [];
  const stack: Open[] = [];
  for (const b of blocks) {
    const t = json.remove(b.attrs, TAG);
    if (t !== undefined && fits !== undefined) {
      pushItem(stack, out, b, t, fits);
    } else {
      closeAll(stack, out);
      out.push(b);
    }
  }
  closeAll(stack, out);
  return out;
}

function pushItem(stack: Open[], out: Node[], para: Node, t: Json, max: number): void {
  const obj = json.asObject(t);
  const lv = obj === undefined ? undefined : json.asU64(json.get(obj, "level"));
  const level = Math.min(lv ?? 1, max);
  const ordered = (obj === undefined ? undefined : json.asBool(json.get(obj, "ordered"))) ?? false;
  while ((stack[stack.length - 1]?.level ?? -1) > level) closeOne(stack, out);
  const top = stack[stack.length - 1];
  if (top !== undefined && top.level === level && top.ordered !== ordered) closeOne(stack, out);
  const cur = stack[stack.length - 1];
  if (cur === undefined || cur.level !== level) {
    const kind = ordered ? "orderedList" : "bulletList";
    stack.push(new Open(level, ordered, Node.element(kind, {}, [])));
  }
  stack[stack.length - 1]?.list.content.push(Node.element("listItem", {}, [para]));
}

/** Closes the innermost list into its parent's last item (or the output). */
function closeOne(stack: Open[], out: Node[]): void {
  const top = stack.pop();
  if (top === undefined) return;
  const parent = stack[stack.length - 1];
  const item = parent?.list.content[parent.list.content.length - 1];
  if (item !== undefined) item.content.push(top.list);
  else out.push(top.list);
}

function closeAll(stack: Open[], out: Node[]): void {
  while (stack.length > 0) closeOne(stack, out);
}
