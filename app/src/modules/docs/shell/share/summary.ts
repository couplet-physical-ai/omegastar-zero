// Access in people's words: level and kind names, a grant's label, and the one-line sentence the Info rail shows.
// Pure: no React, so the rail, the dialog and tests share one vocabulary.

import { LEVELS, type Grant, type Level, type PageAccess, type PrincipalKind, type SpaceAccess } from "../../data/types";

export const LEVEL_WORDS: Record<Level, string> = { view: "Can view", comment: "Can comment", edit: "Can edit", admin: "Admin" };
const LEVEL_SHORT: Record<Level, string> = { view: "view", comment: "comment", edit: "edit", admin: "admin" };
const VERB: Record<Level, string> = { view: "view", comment: "comment", edit: "edit", admin: "manage" };

export const KIND_WORDS: Record<PrincipalKind, string> = { everyone: "Everyone in your organization", department: "Department", team: "Team", group: "Group", role: "Role", person: "Person", agent: "Agent" };

export const rank = (l: Level) => LEVELS.indexOf(l);
export const isGroup = (k: PrincipalKind) => k === "department" || k === "team" || k === "group" || k === "role";

const KIND_ORDER: PrincipalKind[] = ["everyone", "department", "team", "group", "role", "person", "agent"];

/** A unit gone from the directory: its row stays for an admin to remove; it gives nobody access. */
export const GONE_WORDS = "No longer in the directory · gives no access";

/** Lists read the same every time: everyone, then groups, then people, by name. A level change never moves a row. */
export function sortGrants(grants: readonly Grant[]): Grant[] {
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
  return [...grants].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || principalLabel(a).localeCompare(principalLabel(b)));
}

/** "1 person", "12 people". */
export const peopleCount = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "person" : "people"}`;

/** What a grant or principal is called: "Everyone in your organization", "Software", "Docs bot (agent)". */
export function principalLabel(g: { kind: PrincipalKind; label: string; agent?: { name: string } | null }): string {
  if (g.kind === "everyone") return KIND_WORDS.everyone;
  if (g.kind === "agent") return `${g.agent?.name || g.label || "An agent"} (agent)`;
  return g.label.trim() || "Someone";
}

/** The quiet line under a name: "Department · 12 people", an email, "Agent". */
export function principalSub(g: { kind: PrincipalKind; member_count?: number | null; sublabel?: string | null; person?: { email: string } | null; value?: string | null; gone?: boolean | null }): string {
  if (g.kind === "everyone") return "";
  if (g.gone) return GONE_WORDS;
  if (isGroup(g.kind)) return [KIND_WORDS[g.kind], typeof g.member_count === "number" ? peopleCount(g.member_count) : ""].filter(Boolean).join(" · ");
  if (g.kind === "agent") return g.sublabel || "Agent";
  return g.sublabel || g.person?.email || g.value || "";
}

/** "A", "A and B", "A, B and C". */
export function andList(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

const MAX_NAMES = 3;

/** "Ada (admin), Grace and Software (edit)": highest level first, at most three names, then "and N more". */
export function whoPhrase(grants: Grant[]): string {
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
  const sorted = [...grants].sort((a, b) => rank(b.level) - rank(a.level) || principalLabel(a).localeCompare(principalLabel(b)));
  const shown = sorted.slice(0, MAX_NAMES);
  const groups: string[] = [];
  // oxlint-disable-next-line unicorn/no-array-reverse -- reverses an array this code owns, as in the Folio source
  for (const level of [...LEVELS].reverse()) {
    const names = shown.filter((g) => g.level === level).map(principalLabel);
    if (names.length) groups.push(`${andList(names)} (${LEVEL_SHORT[level]})`);
  }
  const more = sorted.length - shown.length;
  return more > 0 ? `${groups.join(", ")} and ${more} more` : groups.join(", ");
}

const isPage = (a: PageAccess | SpaceAccess): a is PageAccess => "restricted" in a;

/** The everyone row of a list, if it has one. */
export const everyoneIn = (grants: readonly Grant[]): Grant | null => grants.find((g) => g.kind === "everyone") ?? null;

/** "Restricted, but everyone in your organization can comment": a restricted list that still lets everyone in, said plainly. */
export const restrictedButEveryone = (level: Level, lock = "Restricted") => `${lock}, but everyone in your organization can ${VERB[level]}`;

/** How a page's restriction is said, or null when it follows its space. */
function lockWords(a: PageAccess | SpaceAccess): string | null {
  if (!isPage(a)) return null;
  if (a.restricted) return "Restricted";
  if (a.inherits_from.kind === "page") return `Restricted through “${a.inherits_from.page?.title || "Untitled"}”`;
  return null;
}

/** Who can see a page or a space, in one sentence: "Everyone in your organization can view", "Restricted: Ada and Grace (edit)". */
export function accessSentence(access: PageAccess | SpaceAccess, spaceName?: string): string {
  const lock = lockWords(access);
  const everyone = everyoneIn(access.grants);
  if (everyone) {
    const extra = access.grants.filter((g) => g.kind !== "everyone" && rank(g.level) > rank(everyone.level));
    const base = lock ? restrictedButEveryone(everyone.level, lock) : `Everyone in your organization can ${VERB[everyone.level]}`;
    return extra.length ? `${base}; ${whoPhrase(extra)}` : base;
  }
  const who = access.grants.length ? whoPhrase(access.grants) : "";
  if (lock) return `${lock}: ${who || "only space admins"}`;
  if (!who) return spaceName ? `Only admins of ${spaceName}` : "No one has access yet";
  return `Only ${who}`;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
