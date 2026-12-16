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
