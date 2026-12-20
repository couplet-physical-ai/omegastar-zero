// The renderer table, and the nodes the editor writes with toDOM (textblocks, lists, quotes, rules, columns).
import * as json from "../../json.ts";
import type { Node } from "../../model.ts";
import { codeBlock } from "./code.ts";
import { embed } from "./embed.ts";
import { image } from "./image.ts";
import { content } from "./inline.ts";
import { file, linkCard } from "./media.ts";
import { u64Str } from "./mod.ts";
import type { W } from "./mod.ts";
import { cell, row, table } from "./table.ts";
import { childPages, decisionItem, DIAGRAM, expand, include, MATH, panel, source, toc } from "./views.ts";

export type Render = (w: W, n: Node) => void;

let RENDERERS: ReadonlyMap<string, Render> | undefined;

/** Built on first use: the table refers to functions of modules that import this one. */
function renderers(): ReadonlyMap<string, Render> {
  RENDERERS ??= new Map<string, Render>([
    ["paragraph", (w, n) => textblock(w, n, "p")],
    ["heading", heading],
    ["bulletList", (w, n) => plain(w, n, "ul", undefined)],
    ["orderedList", orderedList],
    ["taskList", (w, n) => plain(w, n, "ul", "taskList")],
    ["decisionList", (w, n) => plain(w, n, "ul", "decisionList")],
    ["listItem", (w, n) => plain(w, n, "li", undefined)],
    ["taskItem", taskItem],
    ["decisionItem", decisionItem],
    ["blockquote", (w, n) => plain(w, n, "blockquote", undefined)],
    ["codeBlock", codeBlock],
    ["horizontalRule", rule],
    ["table", table],
    ["tableRow", row],
    ["tableHeader", (w, n) => cell(w, n, "th")],
    ["tableCell", (w, n) => cell(w, n, "td")],
    ["image", image],
    ["file", file],
    ["embed", embed],
    ["linkCard", linkCard],
    ["panel", panel],
    ["expand", expand],
    ["columns", columns],
    ["column", column],
    ["toc", toc],
    ["childPages", childPages],
    ["include", include],
    ["mathBlock", (w, n) => source(w, n, MATH)],
    ["diagram", (w, n) => source(w, n, DIAGRAM)],
  ]);
  return RENDERERS;
}

export function renderer(kind: string): Render | undefined {
  return renderers().get(kind);
}

/** `<tag data-block-id [data-type]>children</tag>`. */
function plain(w: W, n: Node, tag: string, dataType: string | undefined): void {
  w.raw("<");
  w.raw(tag);
  w.blockId(n);
  w.attrOpt("data-type", dataType);
  w.raw(">");
  w.children(n);
  close(w, tag);
}

function close(w: W, tag: string): void {
  w.raw("</");
  w.raw(tag);
  w.raw(">");
}

function rule(w: W, n: Node): void {
  w.raw("<hr");
  w.blockId(n);
  w.raw(">");
}

/** `<p>`/`<hN>` with `data-indent` and `style="text-align:…"` (the editor's textBlockAttrs). */
function textblock(w: W, n: Node, tag: string): void {
  w.raw("<");
  w.raw(tag);
  w.blockId(n);
  if (n.type === "heading") {
    const id = n.blockId();
    if (id !== undefined) w.attr("id", `h-${id}`);
  }
  const indent = json.asU64(json.get(n.attrs, "indent"));
  if (indent !== undefined && indent > 0) {
    w.attr("data-indent", u64Str(indent));
  }
  const align = n.attrStr("textAlign");
  if (align !== undefined) {
    w.attr("style", `text-align:${align}`);
  }
  w.raw(">");
  content(w, n.content);
  close(w, tag);
}

function heading(w: W, n: Node): void {
  const level = Math.min(Math.max(json.asU64(json.get(n.attrs, "level")) ?? 1, 1), 6);
  textblock(w, n, `h${level}`);
}

function orderedList(w: W, n: Node): void {
  w.raw("<ol");
  w.blockId(n);
  const start = json.asU64(json.get(n.attrs, "start"));
  if (start !== undefined && start !== 1) {
    w.attr("start", u64Str(start));
  }
  w.attrOpt("type", n.attrStr("type"));
  w.raw(">");
  w.children(n);
  w.raw("</ol>");
}

/** `li > label > input[checkbox]` + `div > content`, as the editor's task item. */
function taskItem(w: W, n: Node): void {
  const checked = json.asBool(json.get(n.attrs, "checked")) ?? false;
  w.raw('<li data-type="taskItem"');
  w.attr("data-checked", checked ? "true" : "false");
  w.blockId(n);
  w.raw('><label><input type="checkbox" disabled');
  if (checked) {
    w.raw(" checked");
  }
  w.attr("aria-label", taskLabel(Task.from(checked)));
  w.raw("></label><div>");
  w.children(n);
  w.raw("</div></li>");
}

/** A task item's state. */
type Task = "Done" | "Open";
const Task = {
  Done: "Done",
  Open: "Open",
  from(b: boolean): Task {
    return b ? "Done" : "Open";
  },
} as const;

/** The editor's fixed checkbox label: the state only; the item's text is read right after the box, never copied. */
function taskLabel(checked: Task): string {
  return checked === Task.Done ? "Completed task" : "Open task";
}

function columns(w: W, n: Node): void {
  w.raw("<div");
  w.blockId(n);
  w.raw(' data-type="columns" class="os-columns">');
  w.children(n);
  w.raw("</div>");
}

/** `div.os-column[data-width][style=flex:W 1 0%]`. */
function column(w: W, n: Node): void {
  w.raw('<div data-type="column" class="os-column"');
  const width = json.get(n.attrs, "width");
  if (width !== undefined && json.isNumber(width)) {
    const text = json.numberToString(width);
    w.attr("data-width", text);
    if (json.asF64(width) !== 0) {
      w.attr("style", `flex:${text} 1 0%`);
    }
  }
  w.raw(">");
  w.children(n);
  w.raw("</div>");
}
