/**
 * The people directory for pickers and mentions.
 * It searches `GET /api/v1/people` and ranks the answer as a name field should.
 * It looks up one person by id or email, and remembers whom someone picked lately.
 */
import { api } from "../api/client";

/** A person as pickers show them. */
export interface PersonRef {
  id: string;
  name: string;
  email: string;
  /** An API path; `Avatar` loads it with the session. */
  photo_url: string;
  title?: string | null;
}

/** Looks people up for a picker; the default asks the directory. */
export type PeopleSource = (query: string) => Promise<PersonRef[]>;

const PEOPLE = "/api/v1/people";

/** Rows a picker shows at most. */
export const PEOPLE_LIMIT = 8;
/** How long a picker waits after the last key before it asks the server. */
export const PEOPLE_DEBOUNCE_MS = 150;
/** How many people the server is asked for, so ranking has more than the shown rows to choose from. */
const CANDIDATES = 25;

export function photoPath(id: string): string {
  return `${PEOPLE}/${encodeURIComponent(id)}/photo`;
}

interface DirectoryPerson {
  id: string;
  name: string;
  email: string;
  title?: string | null;
}

export function toPersonRef(person: DirectoryPerson): PersonRef {
  return { id: person.id, name: person.name, email: person.email, photo_url: photoPath(person.id), title: person.title ?? null };
}

const byId = new Map<string, Promise<PersonRef | null>>();
const byEmail = new Map<string, Promise<PersonRef | null>>();

/** The person behind an id, asked once per page load; null when the directory does not know it. */
export function lookupPerson(id: string): Promise<PersonRef | null> {
  let found = byId.get(id);
  if (!found) {
    found = api.get<DirectoryPerson>(`${PEOPLE}/${encodeURIComponent(id)}`).then(toPersonRef, () => null);
    byId.set(id, found);
  }
  return found;
}

/** The person with `email`, compared without case, asked once per page load; null when there is none. */
export function lookupPersonByEmail(email: string): Promise<PersonRef | null> {
  const key = email.trim().toLowerCase();
  let found = byEmail.get(key);
  if (!found) {
    found = api
      .get<{ items: DirectoryPerson[] }>(PEOPLE, { q: key, limit: 5 })
      .then((page) => page.items.find((person) => person.email.toLowerCase() === key) ?? null)
      .then((person) => (person ? toPersonRef(person) : null), () => null);
    byEmail.set(key, found);
  }
  return found;
}

/** Lowercase, without accents, so "Zoë" matches "zoe". */
export function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

const words = (query: string) => fold(query).split(/\s+/).filter(Boolean);

/** Whether `needle`'s characters appear in `haystack` in order, as "adlv" in "ada lovelace". */
function inOrder(needle: string, haystack: string): boolean {
  let at = 0;
  for (const char of haystack) {
    if (char === needle[at]) at += 1;
    if (at === needle.length) return true;
  }
  return needle.length === 0;
}

/**
 * How well `query` matches `person`; 0 is no match. Every word of the query has to match.
 * From best to worst, a word matches:
 * 1. the start of the name;
 * 2. the start of any word in the name or email;
 * 3. anywhere in the name, email or title;
 * 4. the letters in order in the name.
 */
export function scorePerson(query: string, person: Pick<PersonRef, "name" | "email" | "title">): number {
  const terms = words(query);
  if (!terms.length) return 1;
  const name = fold(person.name);
  const email = fold(person.email);
  const title = fold(person.title ?? "");
  const nameWords = name.split(/[\s.'-]+/).filter(Boolean);
  const local = email.split("@")[0] ?? "";
  let total = 0;
  for (const [index, term] of terms.entries()) {
    let score = 0;
    if (index === 0 && name.startsWith(term)) score = 5;
    else if (nameWords.some((word) => word.startsWith(term)) || local.startsWith(term) || email.startsWith(term)) score = 4;
    else if (name.includes(term) || email.includes(term)) score = 3;
    else if (title.includes(term)) score = 2;
    else if (term.length > 1 && inOrder(term, name)) score = 1;
    if (!score) return 0;
    total += score;
  }
  return total;
}

/** The people matching `query`, best first; equal scores keep the given order. */
export function rankPeople<T extends Pick<PersonRef, "name" | "email" | "title">>(query: string, people: readonly T[]): T[] {
  return people
    .map((person, index) => ({ person, index, score: scorePerson(query, person) }))
    .filter((entry) => entry.score > 0)
    .toSorted((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.person);
}

/**
 * Active people matching `query`, best first. The server matches one text anywhere in the name,
 * email or title, so it gets the longest word; ranking then checks every word.
 */
export async function searchPeople(query: string, limit = PEOPLE_LIMIT): Promise<PersonRef[]> {
  const longest = words(query).toSorted((a, b) => b.length - a.length)[0];
  if (!longest) return [];
  const page = await api.get<{ items: DirectoryPerson[] }>(PEOPLE, { q: longest, active: true, limit: CANDIDATES });
  return rankPeople(query, page.items.map(toPersonRef)).slice(0, limit);
}

const RECENT_KEY = "omz.people.recent";
/** People a picker offers before anything is typed. */
export const RECENT_LIMIT = 6;

const storage = () => (typeof localStorage === "undefined" ? null : localStorage);

function isPerson(value: unknown): value is PersonRef {
  if (!value || typeof value !== "object") return false;
  const person = value as Record<string, unknown>;
  return typeof person.id === "string" && typeof person.name === "string" && typeof person.email === "string";
}

/** The people picked lately on this device, newest first. */
export function recentPeople(): PersonRef[] {
  try {
    const saved: unknown = JSON.parse(storage()?.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter(isPerson).map(toPersonRef).slice(0, RECENT_LIMIT) : [];
  } catch {
    return [];
  }
}

/** Puts `person` first among the recent people. */
export function rememberPerson(person: PersonRef): void {
  const kept = recentPeople().filter((other) => other.id !== person.id);
  const next = [person, ...kept].slice(0, RECENT_LIMIT).map(({ id, name, email, title }) => ({ id, name, email, title: title ?? null }));
  try {
    storage()?.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Private windows and full storage only lose the recent list.
  }
}

/** What a grant can name. The keys are those `GET /api/v1/docs/principals` returns. */
export type PrincipalKind = "everyone" | "person" | "department" | "team" | "group" | "role" | "agent";

/** The kinds in the order a list shows them, with each group's heading. */
export const PRINCIPAL_GROUPS: readonly { kind: PrincipalKind; title: string }[] = [
  { kind: "everyone", title: "Everyone" },
  { kind: "person", title: "People" },
  { kind: "department", title: "Departments" },
  { kind: "team", title: "Teams" },
  { kind: "group", title: "Groups" },
  { kind: "role", title: "Roles" },
  { kind: "agent", title: "Agents" },
];

/** Someone or something a grant can name, as pickers show it. */
export interface PrincipalRef {
  /** The key a grant stores: `everyone`, `person:<id>`, `department:<id>`, `team:<id>`, `group:<id>`, `role:<name>` or `agent:<id>`. */
  key: string;
  kind: PrincipalKind;
  label: string;
  /** A person's email, or what a group holds. */
  detail?: string | null;
  /** An API path; `Avatar` loads it with the session. */
  photo_url?: string | null;
}

/** Looks principals of `kinds` up for a picker. */
export type PrincipalSource = (query: string, kinds: readonly PrincipalKind[]) => Promise<PrincipalRef[]>;

const PRINCIPALS = "/api/v1/docs/principals";
/** The kinds the principals route takes; it adds `everyone` by itself whenever the query matches it. */
const ASKED: readonly PrincipalKind[] = ["person", "department", "team", "group", "role"];

interface ServedPrincipal {
  principal: string;
  kind: string;
  label: string;
  sublabel?: string | null;
  avatar_url?: string | null;
  member_count?: number | null;
}

const isKind = (kind: string): kind is PrincipalKind => PRINCIPAL_GROUPS.some((group) => group.kind === kind);

/** "1 person", "12 people". */
export function peopleCount(count: number): string {
  return count === 1 ? "1 person" : `${count} people`;
}

/** A row of the principals route as pickers show it; null for a kind this app does not know. */
export function toPrincipalRef(row: ServedPrincipal): PrincipalRef | null {
  if (!isKind(row.kind)) return null;
  const count = typeof row.member_count === "number" ? peopleCount(row.member_count) : null;
  return { key: row.principal, kind: row.kind, label: row.label, detail: row.sublabel || count, photo_url: row.avatar_url ?? null };
}

/** The principals of `kinds` matching `query`, as the principals route orders them. */
export async function searchPrincipals(query: string, kinds: readonly PrincipalKind[]): Promise<PrincipalRef[]> {
  const q = query.trim();
  if (!q) return [];
  const asked = kinds.filter((kind) => ASKED.includes(kind));
  const page = await api.get<{ items: ServedPrincipal[] }>(PRINCIPALS, { q, kinds: asked.join(","), limit: CANDIDATES });
  return page.items.flatMap((row) => toPrincipalRef(row) ?? []).filter((principal) => kinds.includes(principal.kind));
}

/** A person as a principal. */
export function personPrincipal(person: PersonRef): PrincipalRef {
  return { key: `person:${person.id}`, kind: "person", label: person.name, detail: person.email, photo_url: person.photo_url };
}
