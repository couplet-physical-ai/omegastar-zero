import type { User } from "./zulip";

export interface Trigger {
  kind: "mention" | "emoji";
  query: string;
  /** Index of the trigger character in the text. */
  start: number;
}

/** The autocomplete trigger right before the caret: `@name` or `:emoji` (two or more characters). */
export function findTrigger(text: string, caret: number): Trigger | null {
  const before = text.slice(0, caret);
  const mention = /(^|[\s(])@([^\s@*`]{0,40})$/.exec(before);
  if (mention) return { kind: "mention", query: mention[2] ?? "", start: caret - (mention[2]?.length ?? 0) - 1 };
  const emoji = /(^|[\s(])(:)([a-z0-9_+-]{2,40})$/i.exec(before);
  if (emoji) return { kind: "emoji", query: emoji[3] ?? "", start: caret - (emoji[3]?.length ?? 0) - 1 };
  return null;
}

/** Replaces the trigger with `insert` and returns the new text and caret. */
export function applyCompletion(text: string, caret: number, trigger: Trigger, insert: string): { text: string; caret: number } {
  const next = `${text.slice(0, trigger.start)}${insert}${text.slice(caret)}`;
  return { text: next, caret: trigger.start + insert.length };
}

/** The mention markup for a user; names shared by several people carry the id. */
export function mentionMarkup(user: User, all: User[]): string {
  const dup = all.some((u) => u.user_id !== user.user_id && u.full_name === user.full_name);
  return dup ? `@**${user.full_name}|${user.user_id}** ` : `@**${user.full_name}** `;
}

/** Active people whose name (any word) or email starts with the query; prefix-of-full-name first. */
export function matchUsers(users: User[], query: string, me: number, limit = 8): User[] {
  const q = query.toLowerCase();
  const active = users.filter((u) => u.is_active !== false && !u.is_bot);
  const score = (u: User): number => {
    const name = u.full_name.toLowerCase();
    if (name.startsWith(q)) return 0;
    if (name.split(/\s+/).some((w) => w.startsWith(q))) return 1;
    if (u.email.toLowerCase().startsWith(q) || (u.delivery_email ?? "").toLowerCase().startsWith(q)) return 2;
    return -1;
  };
  return active
    .map((u) => ({ u, s: score(u) }))
    .filter((x) => x.s >= 0)
    .toSorted((a, b) => a.s - b.s || Number(a.u.user_id === me) - Number(b.u.user_id === me) || a.u.full_name.localeCompare(b.u.full_name))
    .slice(0, limit)
    .map((x) => x.u);
}

/** Wraps the selection in markdown markers (or inserts them around a placeholder). */
export function wrapSelection(
  text: string,
  start: number,
  end: number,
  before: string,
  after: string = before,
  placeholder = "text",
): { text: string; start: number; end: number } {
  const selected = text.slice(start, end) || placeholder;
  const next = `${text.slice(0, start)}${before}${selected}${after}${text.slice(end)}`;
  return { text: next, start: start + before.length, end: start + before.length + selected.length };
}

/** Markdown for an uploaded file: images and other files are both links the server previews. */
export function uploadMarkdown(name: string, url: string): string {
  const safe = name.replace(/[[\]]/g, "");
  return `[${safe}](${url})`;
}
