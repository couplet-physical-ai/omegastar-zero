// The rows the shared suggestion overlay renders: "Recent" then every group for "/", ranked results for "/query".
import type { Editor } from "@tiptap/core";
import type { ReactNode } from "react";
import type { SuggestItem } from "../../suggest";
import { CATALOG, type SlashItem } from "./catalog";
import { cantGoHere, namedBlocked } from "./blocked";
import { MIN_SCORE, nameScore, rank, recentItems, type RecentStore } from "./rank";
import { isAvailable, pickItem } from "./run";

export const RECENT_GROUP = "Recent";

const icons = new Map<string, ReactNode>();

function iconOf(item: SlashItem): ReactNode {
  let el = icons.get(item.id);
  if (!el) {
    el = <item.icon size={16} strokeWidth={1.75} aria-hidden="true" />;
    icons.set(item.id, el);
  }
  return el;
}

function entry(item: SlashItem, recent: RecentStore, group?: string, keyPrefix = ""): SuggestItem {
  return {
    key: `${keyPrefix}${item.id}`,
    label: item.label,
    text: `${item.label}, ${item.description}`,
    icon: iconOf(item),
    detail: item.description,
    hint: item.hint ? <span className="os-slash-md">{item.hint}</span> : undefined,
    group,
    run: (editor, range) => {
      if (pickItem(editor, range, item)) recent.push(item.id);
    },
  };
}

/** Availability depends only on the node types around the caret, so typing the query reuses it. */
const offerCache = new WeakMap<Editor, { key: string; items: SlashItem[] }>();

function contextKey(editor: Editor): string {
  const $from = editor.state.selection.$from;
  let key = "";
  for (let d = 0; d <= $from.depth; d += 1) key += `${$from.node(d).type.name}/`;
  return key;
}

/** What the menu offers in this editor right now (unregistered commands and wrong contexts are left out). */
export function offeredItems(editor: Editor): SlashItem[] {
  const key = contextKey(editor);
  const hit = offerCache.get(editor);
  if (hit?.key === key) return hit.items;
  const items = CATALOG.filter((it) => isAvailable(editor, it));
  offerCache.set(editor, { key, items });
  return items;
}

export function slashEntries(query: string, editor: Editor, recent: RecentStore): SuggestItem[] {
  const offered = offeredItems(editor);
  const ids = recent.get();
  if (query.trim()) return rank(query, offered, ids).map((it) => entry(it, recent));
  return [
    ...recentItems(offered, ids).map((it) => entry(it, recent, RECENT_GROUP, "recent:")),
    ...offered.map((it) => entry(it, recent, it.group)),
  ];
}

export interface SlashResults {
  items: SuggestItem[];
  /** Why the block the query names is missing ("Columns can't go inside a list"), or null. */
  note: string | null;
}

/** The rows plus a note when the named block cannot go here; then only blocks matched by name stay listed. */
export function slashResults(query: string, editor: Editor, recent: RecentStore): SlashResults {
  const offered = offeredItems(editor);
  const named = namedBlocked(query, editor, offered);
  if (!named) return { items: slashEntries(query, editor, recent), note: null };
  const kept = rank(query, offered, recent.get()).filter((it) => nameScore(query, it) >= MIN_SCORE);
  return { items: kept.map((it) => entry(it, recent)), note: cantGoHere(named, editor) };
}

/** Any catalogue item matches (used to keep a "/query with spaces" open only while it still finds something). */
export const anyMatch = (query: string): boolean => rank(query, CATALOG, []).length > 0;
