// Bullet, ordered, task and decision lists, with GitHub and Google Docs task markup.
import type { Dom, El } from "../arena.ts";
import * as json from "../../json.ts";
import type { JsonObject } from "../../json.ts";
import { Node } from "../../model.ts";
import { parseI64, trim } from "../../rs.ts";
import type { Flow } from "./flow.ts";
import { block } from "./mod.ts";
import type { Ctx, Reader } from "./mod.ts";
import { dataAttrs } from "./own.ts";

type Kind = "Bullet" | "Ordered" | "Task" | "Decision";

/** (list node, item node) */
function names(kind: Kind): [string, string] {
  switch (kind) {
    case "Bullet":
      return ["bulletList", "listItem"];
    case "Ordered":
      return ["orderedList", "listItem"];
    case "Task":
      return ["taskList", "taskItem"];
    case "Decision":
      return ["decisionList", "decisionItem"];
  }
}

export function bullet(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  list(r, el, ctx, flow, "Bullet");
}

export function ordered(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  list(r, el, ctx, flow, "Ordered");
}

export function taskList(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  list(r, el, ctx, flow, "Task");
}

export function decisionList(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  list(r, el, ctx, flow, "Decision");
}

function list(r: Reader, el: El, ctx: Ctx, flow: Flow, given: Kind): void {
  if (!ctx.room(3)) {
    block(r, el, ctx, flow);
    return;
  }
  const plain = given === "Bullet" || given === "Ordered";
  const kind: Kind = plain && allTasks(r.dom, el) ? "Task" : given;
  const its = items(r, el, ctx.deeper(1), kind);
  if (its.length === 0) return;
  const node = r.node(names(kind)[0], listAttrs(el, kind), its);
  flow.block(node);
}

function listAttrs(el: El, kind: Kind): JsonObject {
  const attrs = dataAttrs(el, names(kind)[0]);
  if (kind !== "Ordered") return attrs;
  json.remove(attrs, "type");
  const s = el.attr("start");
  const start = s === undefined ? undefined : parseI64(trim(s));
  if (start !== undefined) json.set(attrs, "start", start);
  const t = el.attr("type");
  if (t !== undefined && ["1", "a", "A", "i", "I"].includes(t)) json.set(attrs, "type", t);
  return attrs;
}

/** `<li>` children become items; anything else between them joins the previous item. */
function items(r: Reader, el: El, ctx: Ctx, kind: Kind): Node[] {
  const dom = r.dom;
  const out: Node[] = [];
  for (const c of dom.children(el.id)) {
    if (r.exhausted()) break;
    const li = dom.el(c);
    if (li !== undefined && li.name === "li") {
      out.push(item(r, li, ctx, kind));
    } else {
      stray(r, c, ctx, kind, out);
    }
  }
  return out;
}

function stray(r: Reader, id: number, ctx: Ctx, kind: Kind, out: Node[]): void {
  const blocks = r.blocksOfIds([id], ctx.deeper(1));
  if (blocks.length === 0) return;
  const last = out[out.length - 1];
  if (last !== undefined && kind !== "Decision") {
    for (const b of blocks) last.content.push(b);
  } else {
    const node = r.node(names(kind)[1], {}, shape(kind, blocks));
    out.push(node);
  }
}

function item(r: Reader, li: El, ctx: Ctx, kind: Kind): Node {
  const name = names(kind)[1];
  const view = kind === "Decision" ? domView(r.dom, li) : undefined;
  const attrs = dataAttrs(view ?? li, name);
  if (kind === "Task" && !json.has(attrs, "checked")) {
    json.set(attrs, "checked", taskState(r.dom, li) ?? false);
  }
  const content =
    kind === "Decision"
      ? inlineOnly(r.textblockOf(li.id, ctx.deeper(1), Node.element("paragraph", {}, [])))
      : leadParagraph(r.blocksOf(li.id, ctx.deeper(1)));
  return r.node(name, attrs, content);
}

/** `DocStatic`'s `li.node-decisionItem > div.os-decision[data-state][data-block-id]`. */
function domView(dom: Dom, li: El): El | undefined {
  return dom.childEls(li.id).find((c) => c.hasClass("os-decision"));
}

function shape(kind: Kind, blocks: Node[]): Node[] {
  return kind === "Decision" ? inlineOnly(blocks) : leadParagraph(blocks);
}

/** List items start with a paragraph. */
function leadParagraph(blocks: Node[]): Node[] {
  const first = blocks[0];
  if (first === undefined || first.type !== "paragraph") blocks.unshift(Node.element("paragraph", {}, []));
  return blocks;
}

/** Decision items hold inline content: textblocks joined by hard breaks. */
function inlineOnly(blocks: Node[]): Node[] {
  const out: Node[] = [];
  for (const b of blocks) {
    if (b.type !== "paragraph" && b.type !== "heading") continue;
    if (out.length > 0) out.push(Node.element("hardBreak", {}, []));
    for (const c of b.content) out.push(c);
  }
  return out;
}

function allTasks(dom: Dom, el: El): boolean {
  const lis = dom.childEls(el.id).filter((c) => c.name === "li");
  return lis.length > 0 && lis.every((li) => taskState(dom, li) !== undefined);
}

/** `checked` when `li` is a task item, `undefined` when it is not. */
function taskState(dom: Dom, li: El): boolean | undefined {
  const c = li.attr("data-checked");
  if (c !== undefined) return c === "true";
  if (li.attr("role") === "checkbox") return li.attr("aria-checked") === "true";
  return leadingCheckbox(dom, li);
}

/** A checkbox before any text (GitHub `task-list-item`, plain pastes); one inside a nested list is that list's. */
function leadingCheckbox(dom: Dom, li: El): boolean | undefined {
  const stack: number[] = [...dom.children(li.id)].toReversed();
  for (let k = 0; k < 16; k++) {
    const n = stack.pop();
    if (n === undefined) return undefined;
    const t = dom.text(n);
    if (t !== undefined && trim(t).length > 0) return undefined;
    const e = dom.el(n);
    if (e !== undefined && e.name === "input") {
      const type = e.attr("type");
      const checkbox = type !== undefined && isAsciiCaseless(type, "checkbox");
      return checkbox ? e.attr("checked") !== undefined : undefined;
    }
    if (e !== undefined && (e.name === "ul" || e.name === "ol" || e.name === "li")) continue;
    const ch = dom.children(n);
    for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i] as number);
  }
  return undefined;
}

/** `eq_ignore_ascii_case`: same length and equal after ASCII lowercasing only. */
function isAsciiCaseless(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x >= 0x41 && x <= 0x5a) x += 0x20;
    if (y >= 0x41 && y <= 0x5a) y += 0x20;
    if (x !== y) return false;
  }
  return true;
}
