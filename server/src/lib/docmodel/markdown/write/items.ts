// List, task and decision items: the marker line carries the item's comment, then its first paragraph's text.
import * as json from "../../json.ts";
import type { Node } from "../../model.ts";
import * as atoms from "./atoms.ts";
import * as inert from "./inert.ts";
import { Ctx, Fence, lines as inlineLines } from "./inline.ts";
import { Markers, indented, needsGuard, sameFamily } from "./mod.ts";
import type { Writer } from "./mod.ts";

const U64_MAX = 18446744073709551615n;

/** `Writer::list`. */
export function writerList(w: Writer, n: Node, alt: Markers): string[] {
  const start = json.asU64(json.get(n.attrs, "start")) ?? 1;
  const out: string[] = [];
  for (let i = 0; i < n.content.length; i++) {
    const item = n.content[i] as Node;
    let marker: string;
    if (n.type === "orderedList") {
      let num = BigInt(start) + BigInt(i);
      if (num > U64_MAX) num = U64_MAX;
      marker = `${num}${alt === Markers.Alt ? ")" : "."}`;
    } else {
      marker = alt === Markers.Alt ? "*" : "-";
    }
    out.push(...writerItem(w, item, marker));
  }
  return out;
}

function writerItem(w: Writer, item: Node, marker: string): string[] {
  const [head, task] = itemHead(item, marker);
  const p0 = item.content[0];
  const first = p0 !== undefined && p0.type === "paragraph" ? p0 : undefined;
  const rest = first !== undefined ? item.content.slice(1) : item.content;
  const ids: string[] = [];
  if (w.ids) {
    for (const x of [item, first]) {
      const id = x?.blockId();
      if (id !== undefined) ids.push(id);
    }
  }
  const comment0 = atoms.comment(ids, first !== undefined ? atoms.hiddenPairs(first) : []);
  const lines0 =
    first !== undefined ? inlineLines(first.content, Ctx.Para, w.pageTitle, Fence.from(w.fenced)) : [];
  const raw = !task && first !== undefined && inert.rawUnsafe(first.content, w.pageTitle);
  const [comment, lines] = raw ? split(comment0, lines0) : [guard(comment0, lines0), lines0];
  if (lines.length === 0 && comment === undefined && rest.length > 0) lines.push("&nbsp;");
  return itemLines(w, head, comment, lines, rest, marker.length + 1);
}

/** `Writer::decision`. */
export function writerDecision(w: Writer, d: Node): string[] {
  const head = d.attrStr("state") === "undecided" ? "- [ ]" : "- [x]";
  const ids: string[] = [];
  if (w.ids) {
    const id = d.blockId();
    if (id !== undefined) ids.push(id);
  }
  const lines = inlineLines(d.content, Ctx.Para, w.pageTitle, Fence.from(w.fenced));
  const comment = guard(atoms.comment(ids, []), lines);
  return itemLines(w, head, comment, lines, [], 2);
}

/** `head [comment] first-line`, the paragraph's other lines and the item's other blocks, indented by `width`. */
function itemLines(
  w: Writer,
  head: string,
  comment: string | undefined,
  lines: readonly string[],
  rest: readonly Node[],
  width: number,
): string[] {
  const indent = " ".repeat(width);
  let first = head;
  if (comment !== undefined) first += ` ${comment}`;
  if (lines.length > 0) first += ` ${lines[0] as string}`;
  const out = [first];
  for (const l of indented(indent, lines.slice(1))) out.push(l);
  let prev: Node | undefined;
  let alt = false;
  for (const b of rest) {
    alt = sameFamily(prev, b) && !alt;
    if (prev !== undefined || !interrupts(b)) out.push("");
    for (const l of indented(indent, w.block(b, Markers.from(alt)))) out.push(l);
    prev = b;
  }
  return out;
}

/** The marker with a task box when the item has one (its comment then follows the box, so it is inline HTML). */
function itemHead(item: Node, marker: string): [string, boolean] {
  const checked = json.get(item.attrs, "checked");
  if (checked === true) return [`${marker} [x]`, true];
  if (checked === false) return [`${marker} [ ]`, true];
  return [marker, false];
}

/** A comment in front of item text that would otherwise read as a link reference definition or an HTML block. */
function guard(comment: string | undefined, lines: readonly string[]): string | undefined {
  if (comment !== undefined) return comment;
  return needsGuard(lines) ? atoms.NOOP : undefined;
}

/**
 * After `- <!-- … -->`, `CommonMark` treats the rest of the line as raw HTML.
 * Put text that could hold a tag on the next line; the reader drops that line break.
 * Use the guard if the text must not open a line.
 */
function split(comment: string | undefined, lines: string[]): [string | undefined, string[]] {
  if (needsGuard(lines) && lines.length > 0) lines[0] = `${inert.GUARD}${lines[0] as string}`;
  if (comment !== undefined && lines.length > 0) {
    lines.unshift(comment);
    return [undefined, lines];
  }
  return [comment, lines];
}

/**
 * Whether a list can follow a list item's paragraph without a blank line.
 * An empty first item would read as a setext underline or paragraph text.
 */
function interrupts(b: Node): boolean {
  const p = b.content[0]?.content[0];
  const firstEmpty = p === undefined || p.content.length === 0;
  let kindOk: boolean;
  switch (b.type) {
    case "bulletList":
    case "taskList":
      kindOk = true;
      break;
    case "orderedList":
      kindOk = (json.asU64(json.get(b.attrs, "start")) ?? 1) === 1;
      break;
    default:
      kindOk = false;
  }
  return kindOk && !firstEmpty;
}
