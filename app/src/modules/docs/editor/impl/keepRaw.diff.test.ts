// @vitest-environment jsdom
// keepRaw wraps y-tiptap's private write path: random local edits, the same on two copies of one Y doc, one written
// through keepRaw and one unfiltered. Text and every attr an edit changed must be identical; keepRaw may differ only
// by leaving a peer's raw value that the reference rewrote as its sanitized form. Without hostile attrs: identical.
import "../testing/setup";
import { afterAll, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import * as Y from "yjs";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { buildExtensions } from "./extensions";
import { unfiltered } from "./keepRaw";
import { markAttrs, nodeAttrs } from "../../schema/check";
import { yFragmentToJSON } from "../../schema/yjson";

const ids = vi.hoisted(() => ({ n: 0 }));
vi.mock("../../schema/spec", async (orig) => ({ ...(await orig<typeof import("../../schema/spec")>()), newBlockId: () => `nb${String((ids.n += 1)).padStart(8, "0")}` }));

type J = { type: string; attrs?: Record<string, unknown>; content?: J[]; marks?: { type: string; attrs?: Record<string, unknown> }[]; text?: string };

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0), s / 2 ** 32);
}

/** JSON written straight into Yjs with no schema check, as a peer or script can. */
function toY(n: J): Y.XmlElement {
  const el = new Y.XmlElement(n.type);
  for (const [k, v] of Object.entries(n.attrs ?? {})) if (v !== null && v !== undefined) el.setAttribute(k, v as string);
  el.insert(0, (n.content ?? []).map((c) => (c.type === "text" ? textY(c) : toY(c))));
  return el;
}
function textY(n: J): Y.XmlText {
  const t = new Y.XmlText();
  t.insert(0, n.text ?? "", Object.fromEntries((n.marks ?? []).map((m) => [m.type, m.attrs ?? {}])));
  return t;
}

const para = (id: string, text: string, attrs: Record<string, unknown> = {}, marks?: J["marks"]): J => ({ type: "paragraph", attrs: { blockId: id, ...attrs }, content: [{ type: "text", text, marks }] });
const cell = (text: string, attrs: Record<string, unknown> = {}): J => ({ type: "tableCell", attrs, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

function blocks(hostile: boolean): J[] {
  const h = (bad: Record<string, unknown>) => (hostile ? bad : {});
  return [
    para("p1aaaaaaaa", "alpha beta gamma", h({ textAlign: "left; position:fixed", indent: 99 })),
    { type: "heading", attrs: { blockId: "h1aaaaaaaa", level: hostile ? 9 : 2, ...h({ textAlign: { evil: 1 } }) }, content: [{ type: "text", text: "Heading text" }] },
    para("p2aaaaaaaa", "linked words here", {}, [{ type: "link", attrs: { href: hostile ? "javascript:alert(1)" : "https://ok.example/" } }]),
    para("p3aaaaaaaa", "coloured text", {}, [{ type: "textColor", attrs: { color: hostile ? "url(x)" : "red" } }]),
    { type: "codeBlock", attrs: { blockId: "c1aaaaaaaa", language: hostile ? "x{}y" : "rust", ...h({ title: { t: 1 }, lineNumbers: "yes" }) }, content: [{ type: "text", text: "fn main() {}" }] },
    { type: "table", attrs: { blockId: "t1aaaaaaaa", ...h({ layout: "evil" }) }, content: [{ type: "tableRow", content: [cell("one", h({ colspan: { x: 1 }, background: "url(y)" })), cell("two", h({ colwidth: "wide" }))] }] },
    para("p4aaaaaaaa", "omega end"),
  ];
}

/** Two editors on copies of one Y doc: `on` writes through keepRaw, `off` unfiltered. */
function pair(hostile: boolean) {
  const base = new Y.Doc();
  base.getXmlFragment("default").insert(0, blocks(hostile).map(toY));
  const make = () => {
    const y = new Y.Doc();
    Y.applyUpdate(y, Y.encodeStateAsUpdate(base));
    return { y, editor: new Editor({ element: document.createElement("div"), extensions: buildExtensions({ ydoc: y }) }) };
  };
  return { on: make(), off: make() };
}

type Op = { tr: (ed: Editor) => Transaction | null };
const textblocks = (doc: PMNode) => {
  const out: { node: PMNode; pos: number }[] = [];
  doc.descendants((node, pos) => void (node.isTextblock && out.push({ node, pos })));
  return out;
};
const pick = <T,>(r: () => number, xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
const WORDS = ["x", "hello ", " yes", "ü", "  ", "#", "tab"];

/** One random person-level edit, chosen and placed from `r` (identical on both editors). */
function op(r: () => number): Op {
  const kind = pick(r, ["type", "type", "type", "delete", "bold", "split", "heading", "language", "align"]);
  const roll = [r(), r(), r(), r()];
  const at = (ed: Editor, filter = (_n: PMNode) => true) => {
    const tb = textblocks(ed.state.doc).filter((b) => filter(b.node));
    return tb.length ? tb[Math.floor(roll[0]! * tb.length)] : null;
  };
  const inside = (b: { node: PMNode; pos: number }, f: number) => b.pos + 1 + Math.floor(f * (b.node.content.size + 1));
  switch (kind) {
    case "type":
      return { tr: (ed) => ((b) => b && ed.state.tr.insertText(WORDS[Math.floor(roll[2]! * WORDS.length)]!, inside(b, roll[1]!)))(at(ed))! };
    case "delete":
      return { tr: (ed) => ((b) => (b && b.node.content.size > 1 ? ed.state.tr.delete(inside(b, roll[1]! / 2), Math.min(inside(b, roll[1]! / 2) + 1 + Math.floor(roll[2]! * 3), b.pos + 1 + b.node.content.size)) : null))(at(ed)) };
    case "bold":
      return { tr: (ed) => ((b) => (b && b.node.content.size > 1 ? ed.state.tr[roll[3]! < 0.7 ? "addMark" : "removeMark"](b.pos + 1, b.pos + 1 + Math.max(1, Math.floor(roll[2]! * b.node.content.size)), ed.schema.marks.bold!.create()) : null))(at(ed)) };
    case "split":
      return { tr: (ed) => ((b) => (b ? ed.state.tr.split(inside(b, roll[1]!)) : null))(at(ed, (n) => n.type.name === "paragraph" || n.type.name === "heading")) };
    case "heading": {
      const isH = (n: PMNode) => n.type.name === "paragraph" || n.type.name === "heading";
      const level = 1 + Math.floor(roll[2]! * 6);
      return { tr: (ed) => ((b) => (b && typeof b.node.attrs.blockId === "string" ? ed.state.tr.setNodeMarkup(b.pos, ed.schema.nodes.heading, { ...b.node.attrs, level }) : null))(at(ed, isH)) };
    }
    case "language": {
      const isCode = (n: PMNode) => n.type.name === "codeBlock";
      return { tr: (ed) => ((b) => (b ? ed.state.tr.setNodeAttribute(b.pos, "language", pick(() => roll[2]!, ["ts", "python", "go"])) : null))(at(ed, isCode)) };
    }
    default: {
      const isAl = (n: PMNode) => (n.type.name === "paragraph" || n.type.name === "heading") && typeof n.attrs.blockId === "string";
      return { tr: (ed) => ((b) => (b ? ed.state.tr.setNodeAttribute(b.pos, "textAlign", pick(() => roll[2]!, ["center", "right", null])) : null))(at(ed, isAl)) };
    }
  }
}

type Ch = { ch: string; marks: NonNullable<J["marks"]> };
/** A textblock's text, one entry per character with its marks (runs may split differently on the two sides). */
const chars = (j: J): Ch[] => (j.content ?? []).flatMap((c) => [...(c.text ?? "")].map((ch) => ({ ch, marks: c.marks ?? [] })));
const inline = (j: J) => !!j.content?.some((c) => c.type === "text");
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** A mark differs only as keepRaw may: the reference holds the sanitized form of the raw attrs keepRaw left. */
function markDiff(a: Ch, b: Ch, path: string): string[] {
  if (a.ch !== b.ch || a.marks.map((m) => m.type).join() !== b.marks.map((m) => m.type).join()) return [`${path}: "${a.ch}" ${JSON.stringify(a.marks)} ≠ "${b.ch}" ${JSON.stringify(b.marks)}`];
  return a.marks.flatMap((m, i) => (sameJson(m.attrs ?? {}, b.marks[i]!.attrs ?? {}) || sameJson(markAttrs(m.type, m.attrs ?? {}), markAttrs(m.type, b.marks[i]!.attrs ?? {})) ? [] : [`${path} mark ${m.type}`]));
}

function attrDiff(on: J, off: J, edited: Set<string>, path: string): string[] {
  const id = String(off.attrs?.blockId ?? "");
  return [...new Set([...Object.keys(on.attrs ?? {}), ...Object.keys(off.attrs ?? {})])].flatMap((k) => {
    const [a, b] = [on.attrs?.[k], off.attrs?.[k]];
    if (sameJson(a, b)) return [];
    const mine = edited.has(`${id}|${k}`) || edited.has(`${id}|*`);
    const restated = sameJson(nodeAttrs(on.type, { [k]: a })[k], b);
    return mine || !restated ? [`${path}.${k}: on ${JSON.stringify(a)} off ${JSON.stringify(b)}${mine ? " (edited)" : ""}`] : [];
  });
}

/** Every difference between the two Y docs that keepRaw is not allowed to make. */
function forbidden(on: J, off: J, edited: Set<string>, path = "doc"): string[] {
  if (on.type !== off.type) return [`${path}: ${on.type} ≠ ${off.type}`];
  const bad = attrDiff(on, off, edited, path);
  if (inline(on) || inline(off)) {
    const [a, b] = [chars(on), chars(off)];
    if (a.length !== b.length) return [...bad, `${path}: text "${a.map((c) => c.ch).join("")}" ≠ "${b.map((c) => c.ch).join("")}"`];
    return [...bad, ...a.flatMap((c, i) => markDiff(c, b[i]!, `${path}[${i}]`))];
  }
  if ((on.content?.length ?? 0) !== (off.content?.length ?? 0)) return [...bad, `${path}: ${on.content?.length} ≠ ${off.content?.length} children`];
  (on.content ?? []).forEach((c, i) => bad.push(...forbidden(c, off.content![i]!, edited, `${path}/${i}`)));
  return bad;
}

/** blockId → type and attrs in the editor: what an edit changed is what differs before and after it. */
function attrsById(ed: Editor): Map<string, { type: string; attrs: Record<string, unknown> }> {
  const m = new Map<string, { type: string; attrs: Record<string, unknown> }>();
  ed.state.doc.descendants((n) => void (typeof n.attrs.blockId === "string" && m.set(n.attrs.blockId, { type: n.type.name, attrs: n.attrs })));
  return m;
}
function changed(before: ReturnType<typeof attrsById>, after: ReturnType<typeof attrsById>, into: Set<string>) {
  for (const [id, a] of after) {
    const b = before.get(id);
    if (!b || b.type !== a.type) into.add(`${id}|*`);
    else for (const k of Object.keys(a.attrs)) if (JSON.stringify(a.attrs[k]) !== JSON.stringify(b.attrs[k])) into.add(`${id}|${k}`);
  }
}

const text = (j: J): string => j.text ?? (j.content ?? []).map(text).join(inline(j) ? "" : "\n");
const editors: Editor[] = [];
afterAll(() => editors.forEach((e) => e.destroy()));

describe("keepRaw never drops or alters a real edit", () => {
  it.each([
    ["with hostile attrs", true],
    ["without hostile attrs (identical Y docs)", false],
  ])("40 seeded rounds of 30 random edits, %s", (_name, hostile) => {
    for (let round = 0; round < 40; round += 1) {
      const { on, off } = pair(hostile);
      editors.push(on.editor, off.editor);
      const edited = new Set<string>();
      const r = rng(1000 * round + (hostile ? 7 : 3));
      for (let i = 0; i < 30; i += 1) {
        const o = op(r);
        expect(on.editor.getJSON()).toEqual(off.editor.getJSON());
        const mark = ids.n;
        const before = attrsById(on.editor);
        const a = o.tr(on.editor);
        if (a) on.editor.view.dispatch(a);
        changed(before, attrsById(on.editor), edited);
        const after = ids.n;
        ids.n = mark;
        const b = o.tr(off.editor);
        if (b) unfiltered(() => off.editor.view.dispatch(b));
        expect(ids.n).toBe(after);
      }
      const yon = yFragmentToJSON(on.y.getXmlFragment("default")) as unknown as J;
      const yoff = yFragmentToJSON(off.y.getXmlFragment("default")) as unknown as J;
      expect(text(yon)).toBe(text(yoff));
      if (hostile) expect(forbidden(yon, yoff, edited)).toEqual([]);
      else expect(yon).toEqual(yoff);
    }
  });
});
