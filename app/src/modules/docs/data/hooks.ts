// React hooks over the Docs cache: show what is cached now, revalidate behind it, re-render when it changes.

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { ConnectError } from "../host/connect";
import { DEFAULT_MAX_AGE } from "./cache";
import { paths } from "./client";
import { cache, docs, events, syncOwner } from "./store";
import { docsOwnerSeen, onDocsOwnerSeen } from "./person";
import { indexTree, type TreeIndex } from "./tree";
import type * as T from "./types";

export interface QueryState<D> {
  data: D | undefined;
  error: ConnectError | undefined;
  /** Nothing to show yet and a load is running. */
  loading: boolean;
  /** A load is running (with or without something shown). */
  fetching: boolean;
  refresh(): Promise<D | undefined>;
}

export interface QueryOptions {
  maxAgeMs?: number;
  /** Keep the answer on disk too (instant after a restart). */
  persist?: boolean;
  enabled?: boolean;
}

/** One cached read by key (its API path); `load` defaults to GET of the key. */
export function useDocsQuery<D>(key: string | null, load?: () => Promise<D>, o: QueryOptions = {}): QueryState<D> {
  const on = o.enabled !== false && !!key;
  const loader = useRef(load);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  loader.current = load;
  const run = useCallback(() => {
    if (!key) return Promise.resolve(undefined);
    const l = loader.current ?? (() => docs().get<D>(key));
    return cache.fetch<D>(key, l, { persist: o.persist }).catch(() => undefined);
  }, [key, o.persist]);
  const sub = useCallback((fn: () => void) => (key ? cache.subscribe(key, fn) : () => {}), [key]);
  const entry = useSyncExternalStore(sub, () => (key ? cache.entry<D>(key) : undefined));
  // The person becoming known (an offline start learns it late) reads their disk copy then.
  const person = useSyncExternalStore(onDocsOwnerSeen, docsOwnerSeen, docsOwnerSeen);
  useEffect(() => {
    if (!on || !key) return;
    // The disk copy and the network race: on a first visit opening IndexedDB alone took ~1.7 s (QA, WebKit).
    if (o.persist && !cache.entry(key)?.data && syncOwner()) void cache.hydrate<D>(key);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- deps chosen on purpose
    if (cache.due(key, o.maxAgeMs ?? DEFAULT_MAX_AGE)) void run();
  }, [on, key, entry?.stale, run, person]); // eslint-disable-line react-hooks/exhaustive-deps
  return {
    data: entry?.data,
    error: entry?.error,
    loading: on && entry?.data === undefined && (!!entry?.inflight || !entry?.error),
    fetching: !!entry?.inflight,
    refresh: run,
  };
}

/** Keep the server's event stream open while mounted (any Docs view or the Docs sidebar). */
export function useDocsEvents(): void {
  useEffect(() => events.use(), []);
}

/** Listen to server events while mounted. */
export function useDocsEvent(fn: (e: T.DocsEvent) => void) {
  const live = useRef(fn);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  live.current = fn;
  useEffect(() => events.on((e) => live.current(e)), []);
}

/** A list route that answers 404 isn't on this server yet (a list never 404s): its section stays hidden. */
export const routeMissing = (q: { data?: unknown; error?: unknown }) => q.data === undefined && (q.error as { status?: number } | undefined)?.status === 404;

export const useMe = () => useDocsQuery<T.Me>(paths.me(), undefined, { persist: true, maxAgeMs: 60_000 });
export const useSpaces = () => useDocsQuery<T.ListOut<T.DocSpace>>(paths.spaces(), undefined, { persist: true });
export const useSpace = (key: string | null) => useDocsQuery<T.DocSpace>(key ? paths.space(key) : null, undefined, { persist: true });
/** How long a page read stays fresh. An open within this reads nothing more and counts no visit, as in v0.2.5. */
export const PAGE_MAX_AGE = 10_000;
export const usePage = (id: string | null) => useDocsQuery<T.Page>(id ? paths.page(id) : null, id ? () => readPage(id) : undefined, { persist: true, maxAgeMs: PAGE_MAX_AGE });

/** The page read usePage makes (it counts a visit), started before the page view is in. */
export const loadPage = (id: string): Promise<T.Page> => cache.fetch(paths.page(id), () => readPage(id), { persist: true });

/** GET /pages/{id}. A server that leaves out `labels` would otherwise drop the labels a write just answered with. */
async function readPage(id: string): Promise<T.Page> {
  const page = await docs().get<T.Page>(paths.page(id));
  const known = cache.peek<T.Page>(paths.page(id))?.labels;
  return page.labels === undefined && known !== undefined ? { ...page, labels: known } : page;
}
export const useRecent = () => useDocsQuery<T.ListOut<T.Visit>>(paths.recent(), undefined, { persist: true });
export const useStarred = () => useDocsQuery<T.ListOut<T.StarredItem>>(paths.starred(), undefined, { persist: true });

/** A space's whole tree plus its index (built once per answer). */
export function useTree(spaceKey: string | null): QueryState<T.SpaceTree> & { index: TreeIndex | null } {
  const q = useDocsQuery<T.SpaceTree>(spaceKey ? paths.tree(spaceKey) : null, spaceKey ? () => docs().tree(spaceKey) : undefined, { persist: true, maxAgeMs: 60_000 });
  const index = useMemo(() => (q.data ? indexTree(q.data.nodes) : null), [q.data]);
  return { ...q, index };
}
