// Mentions in stored text, as `contract/mentions.md` defines them: `@[Label](kind:id)`. The app's
// own copy lives in `app/src/ui/mentions.ts`; the SDK test checks that both read and write alike.
import type { Mention, MentionKind, PlacedMention } from "./types";

/** `@[Label](kind:id)`, or `[@Label](kind:id)` as a rich text's Markdown export writes it. `\` escapes in a label. */
const MARKUP = /@\[((?:\\.|[^\]\\\n])+)\]\(([a-z][a-z0-9_-]*):([A-Za-z0-9-]+)\)|\[@((?:\\.|[^\]\\\n])+)\]\(([a-z][a-z0-9_-]*):([A-Za-z0-9-]+)\)/g;

const unescape = (label: string) => label.replace(/\\(.)/g, "$1");
const escape = (label: string) => label.replace(/[\\\]]/g, (char) => `\\${char}`);
const tidy = (label: string) => label.replace(/\s+/g, " ").trim();

/** The stored form of one mention: `@[Label](kind:id)`. */
export function mentionMarkup(mention: Mention): string {
  return `@[${escape(tidy(mention.label))}](${mention.kind}:${mention.id})`;
}

/** Stored text as shown, each mention as `@Label`, and where each mention sits in it. */
export function parseMentions(markup: string): { text: string; mentions: PlacedMention[] } {
  let text = "";
  let last = 0;
  const mentions: PlacedMention[] = [];
  for (const match of markup.matchAll(MARKUP)) {
    const label = unescape(match[1] ?? match[4] ?? "");
    text += markup.slice(last, match.index);
    const start = text.length;
    text += `@${label}`;
    mentions.push({ kind: match[2] ?? match[5] ?? "", id: match[3] ?? match[6] ?? "", label, start, end: text.length });
    last = match.index + match[0].length;
  }
  return { text: text + markup.slice(last), mentions };
}

/** The mentions in stored text, each once, in the order they first appear; only those of `kind` when given. */
export function extractMentions(markup: string, kind?: MentionKind): Mention[] {
  const seen = new Set<string>();
  const found: Mention[] = [];
  for (const { kind: k, id, label } of parseMentions(markup).mentions) {
    const key = `${k}:${id}`;
    if ((kind && k !== kind) || seen.has(key)) continue;
    seen.add(key);
    found.push({ kind: k, id, label });
  }
  return found;
}

/** Stored text as people read it, with `@Label` for each mention. */
export const mentionsToPlainText = (markup: string): string => parseMentions(markup).text;
