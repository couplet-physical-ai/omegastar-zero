// Inline content: marks stay open across adjacent nodes that share them (like `ProseMirror`'s serializer), inline
// atoms are `span.node-<type>.os-node` views (the editor's `views/inline.tsx`).
import * as json from "../../json.ts";
import { mentionPersonId } from "../../mentions.ts";
import type { Mark, Node } from "../../model.ts";
import * as marker from "./marker.ts";
import { docUrlOk, valueText } from "./mod.ts";
import type { W } from "./mod.ts";

/** `ProseMirror`'s break after a textblock that is empty or ends in a non-text node or a newline. */
export const TRAILING_BREAK = '<br class="ProseMirror-trailingBreak">';

/** Writes an inline atom; `inLink`: inside an open link mark (an atom view then writes no anchor of its own). */
type Atom = (w: W, n: Node, inLink: boolean) => void;

function atom(kind: string): Atom | undefined {
  switch (kind) {
    case "pageLink":
      return pageLink;
    case "entityLink":
      return entityLink;
    case "mention":
      return mention;
    case "date":
      return date;
    case "status":
      return status;
    case "emoji":
      return emoji;
    case "math":
      return math;
    default:
      return undefined;
  }
}

/** Marks with a fixed element. */
const SIMPLE: readonly (readonly [string, string, string])[] = [
  ["bold", "<strong>", "</strong>"],
  ["italic", "<em>", "</em>"],
  ["underline", "<u>", "</u>"],
  ["strike", "<s>", "</s>"],
  ["code", "<code>", "</code>"],
  ["subscript", "<sub>", "</sub>"],
  ["superscript", "<sup>", "</sup>"],
];

const MONTHS: readonly string[] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A textblock's inline nodes, then `ProseMirror`'s trailing break where it puts one. */
export function content(w: W, nodes: readonly Node[]): void {
  const opened: [Mark, string][] = [];
  for (const n of nodes) {
    let keep = 0;
    const max = Math.min(opened.length, n.marks.length);
    while (keep < max && (opened[keep] as [Mark, string])[0].eq(n.marks[keep] as Mark)) keep++;
    closeTo(w, opened, keep);
    for (let i = keep; i < n.marks.length; i++) {
      const m = n.marks[i] as Mark;
      const closer = openMark(w, m);
      opened.push([m, closer]);
    }
    node(w, n, opened.some(([mark, end]) => mark.type === "link" && end !== ""));
  }
  closeTo(w, opened, 0);
  if (needsTrailingBreak(nodes)) {
    w.raw(TRAILING_BREAK);
  }
}

function needsTrailingBreak(nodes: readonly Node[]): boolean {
  const n = nodes[nodes.length - 1];
  if (n !== undefined && n.isText()) return (n.text ?? "").endsWith("\n");
  return true;
}

function closeTo(w: W, opened: [Mark, string][], keep: number): void {
  while (opened.length > keep) {
    const top = opened.pop();
    if (top !== undefined) w.raw(top[1]);
  }
}

/** Opens `m` and returns its closing tag ("" when nothing was opened, e.g. an unsafe link). */
function openMark(w: W, m: Mark): string {
  switch (m.type) {
    case "link":
      return link(w, m);
    case "textColor":
      return colored(w, m, '<span data-type="textColor"', "gray", "</span>");
    case "highlight":
      return colored(w, m, "<mark", "yellow", "</mark>");
    default: {
      const hit = SIMPLE.find(([k]) => k === m.type);
      if (hit === undefined) return "";
      w.raw(hit[1]);
      return hit[2];
    }
  }
}

function link(w: W, m: Mark): string {
  const href = json.asStr(json.get(m.attrs, "href")) ?? "";
  if (!docUrlOk("link", "href", href)) {
    return "";
  }
  const on = w.onBase(href);
  w.raw("<a");
  w.attr("href", on);
  w.raw(' target="_blank" rel="noopener noreferrer nofollow">');
  return "</a>";
}

function colored(w: W, m: Mark, start: string, dflt: string, end: string): string {
  w.raw(start);
  w.attr("data-color", json.asStr(json.get(m.attrs, "color")) ?? dflt);
  w.raw(">");
  return end;
}

function node(w: W, n: Node, inLink: boolean): void {
  switch (n.type) {
    case "text":
      w.text(n.text ?? "");
      return;
    case "hardBreak":
      w.raw("<br>");
      return;
    default:
      if (marker.isInline(n.type)) {
        marker.inline(w, n);
        return;
      }
      atom(n.type)?.(w, n, inLink);
  }
}

/** `<span class="node-<type> os-node"><span class="<class>"` (the caller adds attributes, `>` and content). */
function open(w: W, n: Node, cls: string): void {
  w.view("span", n, "span", cls);
}

function close(w: W): void {
  w.endView("span", "span");
}

/**
 * `span.os-pagelink[data-page-id] > a[href] > span.os-pagelink-icon + span.os-pagelink-title`.
 * Inside a link mark, the spans sit in the view without `a` because nested anchors are invalid.
 * Parsing would split nested anchors and lose where the outer link ended.
 */
function pageLink(w: W, n: Node, inLink: boolean): void {
  const page = n.attrStr("pageId") ?? "";
  const url = w.pageUrl(page, n.attrStr("targetBlockId"));
  const title = w.pageTitle(page) ?? "Linked page";
  open(w, n, "os-pagelink");
  w.attrOpt("data-page-id", n.attrStr("pageId"));
  w.dataAttrs(n, ["pageId"]);
  if (!inLink) {
    w.raw("><a");
    w.hrefLocal(url);
  }
  linkBody(w, title, inLink);
  close(w);
}

/** Writes the icon and title spans. Outside a link mark, it also closes the anchor. */
function linkBody(w: W, title: string, inLink: boolean): void {
  w.raw('><span class="os-pagelink-icon" aria-hidden="true"></span><span class="os-pagelink-title">');
  w.text(title);
  w.raw(inLink ? "</span>" : "</span></a>");
}

/** `span.os-entitylink[data-kind] > a[href] > …` as `pageLink` writes it (inside a link mark without the `a`). */
function entityLink(w: W, n: Node, inLink: boolean): void {
  const kind = n.attrStr("kind");
  const id = n.attrStr("id");
  const hook = w.opts.entityUrl;
  let url: string | undefined;
  if (kind !== undefined && id !== undefined) {
    url = (hook === undefined ? undefined : hook(kind, id)) ?? `#e-${kind}-${id}`;
  }
  const title = [n.attrStr("label"), id].find((s) => s !== undefined && s !== "") ?? "Unknown";
  open(w, n, "os-entitylink");
  w.attrOpt("data-kind", kind);
  w.dataAttrs(n, ["kind"]);
  if (!inLink) {
    w.raw("><a");
    if (url !== undefined) {
      entityHref(w, url);
    }
  }
  linkBody(w, title, inLink);
  close(w);
}

/** The editor's own `#e-…` fragment, or a hook URL that passes the local URL check. */
function entityHref(w: W, url: string): void {
  if (url.startsWith("#")) {
    w.attr("href", url);
  } else {
    w.hrefLocal(url);
  }
}

/** `span.os-mention` with `@Label` (else "someone" / "unknown user"); no address, even from old content. */
function mention(w: W, n: Node): void {
  const l = n.attrStr("label");
  // `mentions::person_id` (this renderer only sees `mention` nodes, where both agree).
  const label = l !== undefined && l !== "" ? l : mentionPersonId(n) !== undefined ? "someone" : "unknown user";
  open(w, n, "os-mention");
  w.dataAttrs(n, []);
  w.raw(">@");
  w.text(label);
  close(w);
}

function date(w: W, n: Node): void {
  const d = n.attrStr("date");
  open(w, n, "os-date");
  w.raw("><time");
  w.attrOpt("datetime", d);
  w.raw(">");
  w.text(formatDate(d ?? ""));
  w.raw("</time>");
  close(w);
}

/** `2026-11-13` → `Nov 13, 2026` (the editor's en-US format); anything else as written, or "No date". */
export function formatDate(d: string): string {
  const p = parseDate(d);
  if (p !== undefined) {
    const [y, m, day] = p;
    return `${MONTHS[m - 1] ?? ""} ${day}, ${y}`;
  }
  return d === "" ? "No date" : d;
}

/** `YYYY-MM-DD` with a real month and day. */
function parseDate(d: string): [number, number, number] | undefined {
  // Ten UTF-8 bytes whose digit ranges and dashes are ASCII: exactly ten ASCII characters.
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(d)) return undefined;
  const y = Number(d.slice(0, 4));
  const m = Number(d.slice(5, 7));
  const day = Number(d.slice(8, 10));
  const ok = day >= 1 && day <= daysIn(y, m);
  return ok ? [y, m, day] : undefined;
}

function daysIn(year: number, month: number): number {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  switch (month) {
    case 2:
      return leap ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return month >= 1 && month <= 12 ? 31 : 0;
  }
}

/** `span.os-status[data-tone] > span.os-status-dot + span.os-status-text`. */
function status(w: W, n: Node): void {
  const text = n.attrStr("text") ?? "";
  open(w, n, text === "" ? "os-status is-empty" : "os-status");
  w.attr("data-tone", n.attrStr("tone") ?? "neutral");
  w.dataAttrs(n, ["tone", "text"]);
  w.raw('><span class="os-status-dot" aria-hidden="true"></span><span class="os-status-text">');
  w.text(text === "" ? "Set status" : text);
  w.raw("</span>");
  close(w);
}

/**
 * `span.os-emoji[role=img][aria-label=name][title=:name:]` displays the character.
 * Without a character, the editor's `▫` appears and the class is `is-empty`.
 * The class identifies the placeholder, so a real `▫` reads back unchanged.
 */
function emoji(w: W, n: Node): void {
  const name = n.attrStr("name");
  open(w, n, n.attrStr("char") !== undefined ? "os-emoji" : "os-emoji is-empty");
  w.raw(' role="img"');
  if (name !== undefined) {
    w.attr("aria-label", name);
    w.attr("title", `:${name}:`);
  }
  w.dataAttrs(n, ["char", "name"]);
  w.raw(">");
  w.text(n.attrStr("char") ?? "▫");
  close(w);
}

/** `span.os-math[data-latex] > span.os-math-src` (the client renders `KaTeX`). */
function math(w: W, n: Node): void {
  const v = json.get(n.attrs, "latex");
  const latex = v === undefined ? "" : valueText(v);
  open(w, n, latex === "" ? "os-math is-empty" : "os-math");
  w.attr("data-latex", latex);
  w.dataAttrs(n, ["latex"]);
  w.raw('><span class="os-math-src">');
  w.text(latex === "" ? "TeX" : latex);
  w.raw("</span>");
  close(w);
}
