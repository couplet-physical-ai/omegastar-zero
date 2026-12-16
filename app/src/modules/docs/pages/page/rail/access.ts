// Who can see a page, in one sentence: "Everyone in Engineering can see this page", "Restricted: 3 people and
// Software", "Restricted by Launch plan: Grace Hopper". From GET /pages/{id}/access.

import type { Grant, PageAccess } from "../../../data/types";

const GROUPS = new Set(["department", "team", "role"]);

/** "a", "a and b", "a, b and c". */
export function joinWords(words: string[]): string {
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** The people and groups on an access list, counted the way people say it. */
export function whoCanSee(grants: readonly Grant[]): string {
  if (grants.some((g) => g.kind === "everyone")) return "everyone in your organization";
  const people = grants.filter((g) => g.kind === "person");
  const groups = grants.filter((g) => GROUPS.has(g.kind)).map((g) => g.label);
  const agents = grants.filter((g) => g.kind === "agent").length;
  const words: string[] = [];
  if (people.length === 1) words.push(people[0]?.label ?? "");
  else if (people.length > 1) words.push(`${people.length} people`);
  words.push(...groups.slice(0, 2));
  if (groups.length > 2) words.push(`${groups.length - 2} more groups`);
  if (agents) words.push(agents === 1 ? "1 agent" : `${agents} agents`);
  return words.length ? joinWords(words) : "only space admins";
}

/** One sentence for the Info tab. */
export function accessSentence(a: PageAccess): string {
  const who = whoCanSee(a.grants);
  if (a.restricted) return `Restricted: ${who}.`;
  if (a.inherits_from.kind === "page" && a.inherits_from.page) return `Restricted by ${a.inherits_from.page.title || "Untitled"}: ${who}.`;
  if (who === "everyone in your organization") return "Everyone in your organization can see this page.";
  return `Everyone in ${a.inherits_from.space.name} can see this page.`;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
