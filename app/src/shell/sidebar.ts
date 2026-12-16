import { useSyncExternalStore } from "react";

import { api } from "../api/client";
import { type SidebarLayout, splitNav } from "./nav";

/** Where the layout someone sees comes from: their own, the server default, or the built-in one. */
export type SidebarSource = "personal" | "default" | "built_in";

/** `ui.sidebar_get`: the layout that applies to the caller. */
export interface EffectiveSidebar {
  source: SidebarSource;
  pinned: string[];
  more: string[];
}

/** `ui.sidebar_default_get` and `ui.sidebar_personal_get`. */
export interface SavedSidebar {
  saved: boolean;
  pinned: string[];
  more: string[];
  updated_at: string | null;
}

export const SIDEBAR_PATH = "/api/v1/ui/sidebar";
export const DEFAULT_PATH = "/api/v1/ui/sidebar/default";
export const PERSONAL_PATH = "/api/v1/ui/sidebar/personal";

/** Most pinned pages the phone's tab bar holds next to More; the rest of the pinned ones open from More. */
export const PHONE_TABS = 4;

let current: EffectiveSidebar | null = null;
const listeners = new Set<() => void>();

const publish = (next: EffectiveSidebar | null) => {
  current = next;
  for (const listener of listeners) listener();
};

/** The sidebar layout from the server, or null until it answers or when it cannot (the nav then uses the built-in one). */
export function useSidebarLayout(): EffectiveSidebar | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
    () => null,
  );
}

/** Reads the layout again, as after a save; a failure keeps what the nav shows now. */
export async function reloadSidebar(): Promise<void> {
  try {
    publish(await api.get<EffectiveSidebar>(SIDEBAR_PATH));
  } catch {
    // The ui module is off or the server is older: the built-in layout stays.
  }
}

/** Tests have no server, so they put the layout here. */
export const setSidebarLayout = (layout: EffectiveSidebar | null): void => publish(layout);

const moreKey = (person: string) => `omz.sidebar.more.${person}`;

/** Whether this person left the sidebar's More section open on this device. */
export function moreOpen(person: string): boolean {
  try {
    return localStorage.getItem(moreKey(person)) === "open";
  } catch {
    return false;
  }
}

export function rememberMoreOpen(person: string, open: boolean): void {
  try {
    if (open) localStorage.setItem(moreKey(person), "open");
    else localStorage.removeItem(moreKey(person));
  } catch {
    // Storage is off, as in a private window: the section just starts closed.
  }
}

/** The phone's tab bar: the first pinned pages, and everything else for More. */
export function phoneTabs<T>(pinned: readonly T[], more: readonly T[]): { bar: T[]; more: T[] } {
  return { bar: pinned.slice(0, PHONE_TABS), more: [...pinned.slice(PHONE_TABS), ...more] };
}

/** A layout being edited: module ids in each list, in order. */
export interface Draft {
  pinned: string[];
  more: string[];
}

export type ListName = keyof Draft;

export const listOf = (draft: Draft, id: string): ListName => (draft.pinned.includes(id) ? "pinned" : "more");

const without = (draft: Draft, id: string): Draft => ({
  pinned: draft.pinned.filter((known) => known !== id),
  more: draft.more.filter((known) => known !== id),
});

/** Moves `id` one place up (`-1`) or down (`1`) in its own list; at either end nothing changes. */
export function moveBy(draft: Draft, id: string, by: -1 | 1): Draft {
  const name = listOf(draft, id);
  const list = [...draft[name]];
  const from = list.indexOf(id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= list.length) return draft;
  list.splice(from, 1);
  list.splice(to, 0, id);
  return { ...draft, [name]: list };
}

/** Puts `id` into list `name` just before module `before`, or at the end of that list when `before` is null. */
export function placeBefore(draft: Draft, id: string, name: ListName, before: string | null): Draft {
  if (before === id) return draft;
  const rest = without(draft, id);
  const list = [...rest[name]];
  const at = before === null ? -1 : list.indexOf(before);
  list.splice(at < 0 ? list.length : at, 0, id);
  return { ...rest, [name]: list };
}

/** Pins a module at the end of the pinned list, or sends a pinned one to the top of More. */
export function togglePinned(draft: Draft, id: string): Draft {
  return listOf(draft, id) === "pinned" ? placeBefore(draft, id, "more", draft.more[0] ?? null) : placeBefore(draft, id, "pinned", null);
}

export const sameDraft = (a: Draft, b: Draft): boolean =>
  a.pinned.join() === b.pinned.join() && a.more.join() === b.more.join();

/** The draft for the modules a person sees, placed as `layout` places them. */
export function draftFor(entries: readonly { id: string }[], layout: SidebarLayout): Draft {
  const { primary, more } = splitNav(entries, layout);
  return { pinned: primary.map((entry) => entry.id), more: more.map((entry) => entry.id) };
}
