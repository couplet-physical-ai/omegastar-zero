import type { IconName } from "../ui";

export interface Command {
  id: string;
  title: string;
  group: "Go to" | "Actions";
  icon: IconName;
  keywords?: string;
  run: () => void;
}

function isSubsequence(needle: string, haystack: string): boolean {
  let at = 0;
  for (const char of haystack) {
    if (char === needle[at]) at += 1;
    if (at === needle.length) return true;
  }
  return needle.length === 0;
}

/** How well `query` matches: 0 is no match; a title prefix beats a word prefix beats a substring beats a subsequence. */
export function score(query: string, command: Pick<Command, "title" | "keywords">): number {
  const needle = query.trim().toLowerCase();
  if (!needle) return 1;
  const title = command.title.toLowerCase();
  const text = `${title} ${command.keywords?.toLowerCase() ?? ""}`;
  if (title.startsWith(needle)) return 4;
  if (text.split(/\s+/).some((word) => word.startsWith(needle))) return 3;
  if (text.includes(needle)) return 2;
  if (isSubsequence(needle, title)) return 1;
  return 0;
}

/** The commands matching `query`, best first, keeping the given order among equals. */
export function rank<T extends Pick<Command, "title" | "keywords">>(query: string, commands: readonly T[]): T[] {
  return commands
    .map((command, index) => ({ command, index, score: score(query, command) }))
    .filter((entry) => entry.score > 0)
    .toSorted((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.command);
}
