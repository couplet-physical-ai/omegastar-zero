/**
 * The mention kinds modules add, for the `@` menu below the people.
 * It asks `GET /api/v1/mentions/search` (`contract/mentions.md`) for every kind the caller may read.
 * It drops `person`, which the people search finds.
 * It drops `doc` and `task`, which the menu has never offered.
 * A module that registers a kind on the server, such as Drive's `file`, shows up here with no app change.
 */
import { api } from "../api/client";
import type { Mention } from "./mentions";

/** One thing `mentions.search` found. */
export interface MentionHit {
  kind: string;
  id: string;
  label: string;
  /** A second line, such as a file's folder or a task's ref. */
  detail: string;
  /** The app path that opens it. */
  url: string;
  /** What to store, `@[label](kind:id)`. */
  markup: string;
}

/** Looks up things of the modules' kinds for the `@` menu. */
export type MentionSource = (query: string) => Promise<MentionHit[]>;

const SEARCH = "/api/v1/mentions/search";

/** Kinds the `@` menu leaves out of the search's answer. */
const LEFT_OUT: ReadonlySet<string> = new Set(["person", "doc", "task"]);
/** The markup's kind and id rules; a hit that breaks them could not be stored as a mention. */
const KIND = /^[a-z][a-z0-9_-]*$/;
const ID = /^[A-Za-z0-9-]+$/;

/** Rows the menu shows per kind. */
export const KIND_LIMIT = 5;
/** Hits asked for per page, the most the route gives. */
const PAGE_SIZE = 50;
/**
 * Pages asked for at most. The answer comes kind by kind: people, pages, then the modules' kinds.
 * So the modules' hits can sit past the first page when many people or pages match.
 */
const MAX_PAGES = 3;

/** Whether the `@` menu offers `hit`: a module's kind, a valid kind and id, and a label. */
const offered = (hit: MentionHit) => !LEFT_OUT.has(hit.kind) && KIND.test(hit.kind) && ID.test(hit.id) && hit.label.trim() !== "";

/** The hits the `@` menu shows, grouped by kind in the order the kinds first come, each kind at most `KIND_LIMIT`, each once. */
export function menuHits(hits: readonly MentionHit[]): MentionHit[] {
  const groups = new Map<string, MentionHit[]>();
  const seen = new Set<string>();
  for (const hit of hits) {
    const key = `${hit.kind}:${hit.id}`;
    if (!offered(hit) || seen.has(key)) continue;
    seen.add(key);
    const group = groups.get(hit.kind) ?? [];
    if (group.length < KIND_LIMIT) group.push(hit);
    groups.set(hit.kind, group);
  }
  return [...groups.values()].flat();
}

/** App paths of the hits seen on this page load, by `kind:id`, so a stored mention of a module's kind can link. */
const paths = new Map<string, string>();

/** A path the app can open: one that starts with a single `/`. */
const appPath = (url: unknown): url is string => typeof url === "string" && url.startsWith("/") && !url.startsWith("//");

/** Keeps the app path of each hit. */
export function rememberHits(hits: readonly MentionHit[]): void {
  for (const hit of hits) if (appPath(hit.url)) paths.set(`${hit.kind}:${hit.id}`, hit.url);
}

/** The app path a search hit gave for `mention`, when one was seen on this page load. */
export function hitPath(mention: Pick<Mention, "kind" | "id">): string | null {
  return paths.get(`${mention.kind}:${mention.id}`) ?? null;
}

interface HitPage {
  items?: MentionHit[];
  next_cursor?: string | null;
}

/**
 * The modules' kinds matching `query`, for the `@` menu; nothing for a blank query.
 * It follows `next_cursor` until the answer ends or `MAX_PAGES` were read.
 * It also stops when a page ends inside a kind that already fills its rows, since more of that kind come next.
 * Only the first page may fail.
 */
export async function searchMentionKinds(query: string): Promise<MentionHit[]> {
  const q = query.trim().split(/\s+/).filter(Boolean).join(" ");
  if (!q) return [];
  const found: MentionHit[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    let answer: HitPage;
    try {
      answer = await api.get<HitPage>(SEARCH, { q, limit: PAGE_SIZE, cursor });
    } catch (error) {
      if (page === 0) throw error;
      break;
    }
    const items = Array.isArray(answer.items) ? answer.items : [];
    found.push(...items);
    cursor = answer.next_cursor ?? null;
    const last = items.at(-1);
    if (!cursor || !last) break;
    if (!LEFT_OUT.has(last.kind) && found.filter((hit) => hit.kind === last.kind).length >= KIND_LIMIT) break;
  }
  const hits = menuHits(found);
  rememberHits(hits);
  return hits;
}
