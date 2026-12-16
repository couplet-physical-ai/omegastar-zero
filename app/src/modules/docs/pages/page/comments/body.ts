// Comment bodies as the API wants them (API.md §8: ProseMirror JSON, the docmodel's inline subset): plain text
// with @mentions and bare links in, one paragraph per line; and back to text when a comment is edited.

import { mentionIdOf } from "../../../data/people";

export interface MentionPick {
  /** The bare person id (API.md §8: a mention names a person by this alone; it never stores an address). */
  id: string;
  label: string;
}

export interface PMNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: PMNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

const URL_RE = /\bhttps?:\/\/[^\s<>"]+/g;
const TRAILING = /[.,;:!?)\]}'"]+$/;

/** Text with bare http(s) links as link marks. */
function linkify(text: string): PMNode[] {
  const out: PMNode[] = [];
  let at = 0;
  for (const m of text.matchAll(URL_RE)) {
    const href = m[0].replace(TRAILING, "");
    const start = m.index ?? 0;
    if (start > at) out.push({ type: "text", text: text.slice(at, start) });
    out.push({ type: "text", text: href, marks: [{ type: "link", attrs: { href } }] });
    at = start + href.length;
  }
  if (at < text.length) out.push({ type: "text", text: text.slice(at) });
  return out;
}

const boundary = (line: string, i: number) => i === 0 || /[\s(["']/.test(line[i - 1] ?? "");

/** The earliest "@Label" of a picked mention in `line` from `from` (the longest label wins at one spot). */
function nextMention(line: string, from: number, picks: MentionPick[]): { at: number; m: MentionPick } | null {
  let best: { at: number; m: MentionPick } | null = null;
  for (const m of picks) {
    for (let i = line.indexOf(`@${m.label}`, from); i >= 0; i = line.indexOf(`@${m.label}`, i + 1)) {
      if (!boundary(line, i)) continue;
      if (!best || i < best.at || (i === best.at && m.label.length > best.m.label.length)) best = { at: i, m };
      break;
    }
  }
  return best;
}

export function mentionNode(m: MentionPick): PMNode {
  return { type: "mention", attrs: { id: mentionIdOf(m.id) || null, label: m.label.slice(0, 200) } };
}

function lineNodes(line: string, picks: MentionPick[]): PMNode[] {
  const out: PMNode[] = [];
  let at = 0;
  for (let hit = nextMention(line, 0, picks); hit; hit = nextMention(line, at, picks)) {
    out.push(...linkify(line.slice(at, hit.at)), mentionNode(hit.m));
    at = hit.at + hit.m.label.length + 1;
  }
  out.push(...linkify(line.slice(at)));
  return out;
}

/** The API body for what was typed: `{type:"doc", content:[paragraph…]}`, mentions as mention nodes. */
export function textToBody(text: string, picks: MentionPick[] = []): PMNode {
  const lines = text.replace(/\r\n?/g, "\n").replace(/^\s*\n|\s+$/g, "").split("\n");
  const usable = picks.filter((m) => m.label && mentionIdOf(m.id));
  const content = lines.map((l): PMNode => {
    const inline = lineNodes(l, usable);
    return inline.length ? { type: "paragraph", content: inline } : { type: "paragraph" };
  });
  return { type: "doc", content };
}

const BLOCKS = new Set(["paragraph", "heading", "blockquote", "codeBlock", "listItem", "bulletList", "orderedList"]);

type NameOf = (id: string) => string | undefined;

function walkText(n: PMNode, picks: MentionPick[], nameOf: NameOf): string {
  if (n.type === "text") return n.text ?? "";
  if (n.type === "hardBreak") return "\n";
  if (n.type === "emoji") return String(n.attrs?.char ?? "");
  if (n.type === "mention") return mentionText(n, picks, nameOf);
  const kids = (n.content ?? []).map((c) => walkText(c, picks, nameOf));
  return kids.join(BLOCKS.has(n.content?.[0]?.type ?? "") ? "\n" : "");
}

function mentionText(n: PMNode, picks: MentionPick[], nameOf: NameOf): string {
  const a = n.attrs ?? {};
  const id = mentionIdOf(a.id);
  // The resolved person's name when known (a stored label can say anyone); an id-less node is just its text.
  const label = (id && nameOf(id)) || String(a.label || "someone");
  if (id) picks.push({ id, label });
  return `@${label}`;
}

/** A stored body back to editable text plus the mentions in it (editing a comment). */
export function bodyToDraft(body: unknown, fallback = "", nameOf: NameOf = () => undefined): { text: string; mentions: MentionPick[] } {
  const doc = body as PMNode | null;
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.content)) return { text: fallback, mentions: [] };
  const mentions: MentionPick[] = [];
  return { text: walkText(doc, mentions, nameOf), mentions };
}

/** The "@query" being typed just before the caret, if any. */
export function mentionQuery(text: string, caret: number): { start: number; q: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0 || !boundary(before, at)) return null;
  const q = before.slice(at + 1);
  if (q.length > 40 || q.includes("\n") || /^\s/.test(q) || (q.match(/ /g)?.length ?? 0) > 2) return null;
  return { start: at, q };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
