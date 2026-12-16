/**
 * Mentions in text, as `contract/mentions.md` defines them: `@[Label](kind:id)`, such as
 * `@[Ada Lovelace](person:0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d4)`. A mention shows as `@Label`.
 * The functions here turn stored text into what an input shows and back,
 * and keep mentions in place while someone edits around them.
 */

/** What a mention points at. `person` is the one every module knows; others are listed in the contract. */
export type MentionKind = "person" | "doc" | "task" | (string & {});

export interface Mention {
  kind: MentionKind;
  id: string;
  /** The name shown after `@`, such as a person's name or a page title. */
  label: string;
}

/** A mention as it sits in the shown text: `@Label` from `start` up to, not including, `end`. */
export interface PlacedMention extends Mention {
  start: number;
  end: number;
}

/**
 * `@[Label](kind:id)`, the form writers use, or `[@Label](kind:id)`, the form a rich text's Markdown
 * export gives. In a label `\` escapes the next character, so `]` is written `\]`.
 */
const MARKUP = /@\[((?:\\.|[^\]\\\n])+)\]\(([a-z][a-z0-9_-]*):([A-Za-z0-9-]+)\)|\[@((?:\\.|[^\]\\\n])+)\]\(([a-z][a-z0-9_-]*):([A-Za-z0-9-]+)\)/g;

const unescape = (label: string) => label.replace(/\\(.)/g, "$1");
const escape = (label: string) => label.replace(/[\\\]]/g, (char) => `\\${char}`);

/** A label that fits on one line: newlines and runs of spaces become one space. */
const tidy = (label: string) => label.replace(/\s+/g, " ").trim();

/** The stored form of one mention: `@[Label](kind:id)`. */
export function mentionMarkup(mention: Mention): string {
  return `@[${escape(tidy(mention.label))}](${mention.kind}:${mention.id})`;
}

/** Turns stored text into the text an input shows, with each mention as `@Label`, and where they sit. */
export function parseMentions(markup: string): { text: string; mentions: PlacedMention[] } {
  let text = "";
  let last = 0;
  const mentions: PlacedMention[] = [];
  for (const match of markup.matchAll(MARKUP)) {
    const at = match.index;
    const label = unescape(match[1] ?? match[4] ?? "");
    const kind = match[2] ?? match[5] ?? "";
    const id = match[3] ?? match[6] ?? "";
    text += markup.slice(last, at);
    const start = text.length;
    text += `@${label}`;
    mentions.push({ kind, id, label, start, end: text.length });
    last = at + match[0].length;
  }
  return { text: text + markup.slice(last), mentions };
}

/** The mentions in stored text, each once, in the order they first appear. */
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

/** Stored text as people read it, with `@Label` for each mention; for previews and notifications. */
export const mentionsToPlainText = (markup: string): string => parseMentions(markup).text;

/** Turns shown text and its mentions back into stored text. A mention whose place does not read `@Label` stays plain text. */
export function serializeMentions(text: string, mentions: readonly PlacedMention[]): string {
  let out = "";
  let last = 0;
  for (const mention of mentions.toSorted((a, b) => a.start - b.start)) {
    if (mention.start < last || text.slice(mention.start, mention.end) !== `@${mention.label}`) continue;
    out += text.slice(last, mention.start) + mentionMarkup(mention);
    last = mention.end;
  }
  return out + text.slice(last);
}

/**
 * Where mentions sit after the text changed from `before` to `after`.
 * The edit is the part between the longest common start and end, and when several equal characters
 * could have changed, `caret` (where the caret is after the edit) settles which.
 * Mentions it touches turn plain; later ones move.
 */
export function reconcileMentions(before: string, after: string, mentions: readonly PlacedMention[], caret?: number): PlacedMention[] {
  if (before === after) return [...mentions];
  const max = Math.min(before.length, after.length);
  let head = 0;
  while (head < max && before[head] === after[head]) head += 1;
  // An insertion of n characters ends at the caret, so it starts n before it.
  if (caret !== undefined) head = Math.min(head, Math.max(0, caret - Math.max(0, after.length - before.length)));
  let tail = 0;
  while (tail < max - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  if (caret !== undefined) tail = Math.min(tail, Math.max(0, after.length - caret));
  const editEnd = before.length - tail;
  const shift = after.length - before.length;
  const kept: PlacedMention[] = [];
  for (const mention of mentions) {
    if (mention.end <= head) kept.push(mention);
    else if (mention.start >= editEnd) kept.push({ ...mention, start: mention.start + shift, end: mention.end + shift });
  }
  return kept;
}

/** An `@` someone is typing a mention after: where it is and the query typed since. */
export interface MentionTrigger {
  /** Index of the `@`. */
  start: number;
  query: string;
}

/** Most characters a mention query may hold before the `@` stops counting as a mention. */
export const MENTION_QUERY_MAX = 40;

/**
 * The mention being typed just before `caret`.
 * It starts at an `@` that opens the text or follows a space, an opening bracket or a quote.
 * Up to 40 characters follow, with no newline. One space may sit in the query ("@ada lov");
 * two in a row end it. Inside an existing mention nothing triggers.
 */
export function findTrigger(text: string, caret: number, mentions: readonly PlacedMention[] = []): MentionTrigger | null {
  const from = Math.max(0, caret - MENTION_QUERY_MAX - 1);
  const at = text.lastIndexOf("@", caret - 1);
  if (at < from || at < 0) return null;
  const before = at === 0 ? " " : (text[at - 1] ?? " ");
  if (!/[\s([{"'“‘]/.test(before)) return null;
  if (mentions.some((mention) => at >= mention.start && at < mention.end)) return null;
  const query = text.slice(at + 1, caret);
  if (/\n|\s{2}|^\s|@/.test(query)) return null;
  return { start: at, query };
}

/**
 * Puts `mention` in place of the trigger and the query typed after it, followed by a space unless one
 * follows already. Returns the new text, the mentions and where the caret goes.
 */
export function insertMention(
  text: string,
  mentions: readonly PlacedMention[],
  trigger: MentionTrigger,
  caret: number,
  mention: Mention,
): { text: string; mentions: PlacedMention[]; caret: number } {
  const label = tidy(mention.label);
  const shown = `@${label}`;
  const rest = text.slice(caret);
  const gap = /^\s/.test(rest) ? "" : " ";
  const next = text.slice(0, trigger.start) + shown + gap + rest;
  const shift = next.length - text.length;
  const moved = mentions
    .filter((placed) => placed.end <= trigger.start || placed.start >= caret)
    .map((placed) => (placed.start >= caret ? { ...placed, start: placed.start + shift, end: placed.end + shift } : placed));
  const placed: PlacedMention = { kind: mention.kind, id: mention.id, label, start: trigger.start, end: trigger.start + shown.length };
  return {
    text: next,
    mentions: [...moved, placed].toSorted((a, b) => a.start - b.start),
    caret: trigger.start + shown.length + 1,
  };
}
