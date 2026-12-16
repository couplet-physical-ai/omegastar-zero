/**
 * Mentions in rich text: a text node `@Name` with a link mark whose href is `person:<id>`. The text
 * keeps the page's plain text and Markdown readable (`[@Name](person:<id>)`); see contract/mentions.md.
 */
import type { DocContent } from "./types";

const PERSON = /^person:([A-Za-z0-9-]+)$/;

export const personHref = (id: string): string => `person:${id}`;

/** The person id a `person:` link points at; null for any other link. */
export function personOfHref(href: string): string | null {
  return PERSON.exec(href.trim())?.[1] ?? null;
}

/** The content a mention of `person` inserts: the linked name, then a plain space to type on after. */
export function mentionNodes(person: { id: string; name: string }) {
  return [
    { type: "text", text: `@${person.name.replace(/\s+/g, " ").trim()}`, marks: [{ type: "link", attrs: { href: personHref(person.id) } }] },
    { type: "text", text: " " },
  ];
}

interface Node {
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: Node[];
}

/** The ids of the people a document mentions, each once, in reading order. */
export function documentMentions(document: DocContent): string[] {
  const found: string[] = [];
  const visit = (node: Node) => {
    for (const mark of node.marks ?? []) {
      const id = mark.type === "link" ? personOfHref(String(mark.attrs?.href ?? "")) : null;
      if (id && !found.includes(id)) found.push(id);
    }
    for (const child of node.content ?? []) visit(child);
  };
  visit(document as Node);
  return found;
}

/** An inline node as the editor holds it: its size and its marks. */
export interface InlineChild {
  nodeSize: number;
  marks: readonly { type: { name: string }; attrs: Readonly<Record<string, unknown>> }[];
}

/**
 * The `[start, end)` offsets of the mention holding offset `at` in a block's inline children: the run
 * of neighbours linked to the same person. Backspace removes that span whole. Null outside a mention.
 */
export function mentionSpanAt(children: readonly InlineChild[], at: number): { start: number; end: number } | null {
  const spans: { start: number; end: number; href: string }[] = [];
  let offset = 0;
  for (const child of children) {
    const href = child.marks.find((mark) => mark.type.name === "link")?.attrs.href;
    const person = typeof href === "string" && personOfHref(href) ? href : null;
    const last = spans.at(-1);
    if (person && last?.href === person && last.end === offset) last.end = offset + child.nodeSize;
    else if (person) spans.push({ start: offset, end: offset + child.nodeSize, href: person });
    offset += child.nodeSize;
  }
  const span = spans.find((candidate) => candidate.start <= at && at < candidate.end);
  return span ? { start: span.start, end: span.end } : null;
}
