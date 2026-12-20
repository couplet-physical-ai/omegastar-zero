// Docs' read cache: stale-while-revalidate by key (the API path). What is cached shows at once; it refetches when
// older than its max age, when a write or a server event invalidates it, or on demand. Persisted keys survive a
// restart in IndexedDB, so a page opened before paints from disk before the network answers.

import { asConnectError, type ConnectError } from "../host/connect";
import { kvDel, kvGet, kvSet } from "./kv";

export interface Entry<T = unknown> {
  data?: T;
  error?: ConnectError;
  /** When `data` arrived (0: never, or from disk). */
  at: number;
  /** Marked stale by a write or an event: refetch on next use. */
  stale: boolean;
  inflight?: Promise<T>;
  /** Invalidated while `inflight` ran: its answer may predate the change, so one more load follows it. */
  again?: boolean;
}

export type KeyMatch = string | RegExp | ((key: string) => boolean);
const matches = (m: KeyMatch, key: string) => (typeof m === "string" ? key === m || key.startsWith(`${m}?`) : m instanceof RegExp ? m.test(key) : m(key));

export const DEFAULT_MAX_AGE = 30_000;

export class DocsCache {
  private entries = new Map<string, Entry>();
  private subs = new Map<string, Set<() => void>>();
  private loaders = new Map<string, () => Promise<unknown>>();
  private persisted = new Set<string>();
  /** Bumps on every change: useSyncExternalStore snapshots. */
  version = 0;

  entry<T>(key: string): Entry<T> | undefined {
    return this.entries.get(key) as Entry<T> | undefined;
  }

  peek<T>(key: string): T | undefined {
    return this.entries.get(key)?.data as T | undefined;
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  subscribe(key: string, fn: () => void): () => void {
    let set = this.subs.get(key);
    if (!set) this.subs.set(key, (set = new Set()));
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (!set!.size) this.subs.delete(key);
    };
  }

  private notify(key: string) {
    this.version++;
    for (const fn of Array.from(this.subs.get(key) ?? [])) fn();
  }

  private put(key: string, e: Entry) {
    this.entries.set(key, e);
    this.notify(key);
  }

  /** Replace the data (a write's answer, an optimistic change); `undefined` removes the entry. */
  set<T>(key: string, next: T | undefined | ((prev: T | undefined) => T | undefined)) {
    const cur = this.entries.get(key);
    const data = typeof next === "function" ? (next as (p: T | undefined) => T | undefined)(cur?.data as T | undefined) : next;
    if (data === undefined) {
      this.entries.delete(key);
      this.notify(key);
      return;
    }
    this.put(key, { ...cur, data, at: Date.now(), stale: false, error: undefined, inflight: cur?.inflight });
    if (this.persisted.has(key)) void kvSet(key, data);
  }

  /** Load `key` (deduped while one load is in flight); with `persist`, the answer is kept on disk too. With
   *  `fresh: false` the answer shows at once but counts as old, so the next reader loads it again (a warm-up). */
  fetch<T>(key: string, load: () => Promise<T>, opts: { persist?: boolean; fresh?: boolean } = {}): Promise<T> {
    this.loaders.set(key, load);
    if (opts.persist) this.persisted.add(key);
    const cur = this.entries.get(key) as Entry<T> | undefined;
    if (cur?.inflight) return cur.inflight;
    const p = load().then(
      (data) => {
        const again = !!this.entries.get(key)?.again;
        this.put(key, { data, at: opts.fresh === false ? 0 : Date.now(), stale: again });
        if (this.persisted.has(key)) void kvSet(key, data);
        if (again && this.subs.get(key)?.size) void this.fetch(key, load, opts).catch(() => {});
        return data;
      },
      (e) => {
        const now = this.entries.get(key);
        this.put(key, { ...now, at: now?.at ?? 0, stale: now?.stale ?? false, error: asConnectError(e), inflight: undefined, again: undefined });
        throw e;
      },
    );
    this.put(key, { ...(cur ?? { at: 0, stale: false }), inflight: p });
    return p;
  }

  /** Whether `key` should be fetched now: never loaded, stale, failed, or older than `maxAge`. */
  due(key: string, maxAge = DEFAULT_MAX_AGE): boolean {
    const e = this.entries.get(key);
    if (!e || e.inflight) return !e;
    return e.stale || !!e.error || !e.at || Date.now() - e.at > maxAge;
  }

  /** Fill an empty entry from disk (a restart): shown at once, then revalidated. */
  async hydrate<T>(key: string): Promise<T | undefined> {
    const have = this.entries.get(key);
    if (have?.data !== undefined) return have.data as T;
    const disk = await kvGet<T>(key);
    if (disk === undefined || this.entries.get(key)?.data !== undefined) return this.peek<T>(key);
    this.put(key, { ...this.entries.get(key), data: disk, at: 0, stale: true });
    return disk;
  }

  /** Mark matching keys stale; the ones someone is watching refetch now. */
  invalidate(...ms: KeyMatch[]) {
    for (const key of Array.from(this.entries.keys())) {
      if (!ms.some((m) => matches(m, key))) continue;
      const e = this.entries.get(key)!;
      this.entries.set(key, { ...e, stale: true, again: !!e.inflight });
      const load = this.loaders.get(key);
      if (load && this.subs.get(key)?.size) void this.fetch(key, load).catch(() => {});
      else this.notify(key);
    }
  }

  /** Remove matching keys from memory and disk (content the person can no longer see); watchers refetch. */
  forget(...ms: KeyMatch[]) {
    for (const key of [...this.entries.keys(), ...this.persisted]) {
      if (!ms.some((m) => matches(m, key))) continue;
      this.entries.delete(key);
      if (this.persisted.has(key)) void kvDel(key);
      const load = this.loaders.get(key);
      if (load && this.subs.get(key)?.size) void this.fetch(key, load).catch(() => {});
      else this.notify(key);
    }
  }

  /** Remove everything (sign-out, tests). */
  clear() {
    const keys = [...this.entries.keys()];
    this.entries.clear();
    this.loaders.clear();
    for (const k of keys) this.notify(k);
  }
}

export interface MutateOptions<R> {
  /** Keys to snapshot before `apply` and put back if the write fails. */
  touches?: string[];
  /** The optimistic change, applied at once. */
  apply?(c: DocsCache): void;
  /** The write. */
  run(): Promise<R>;
  /** With the answer: settle the cache (e.g. put the server's row). */
  settle?(c: DocsCache, result: R): void;
  /** Keys to refetch once the write landed. */
  invalidate?: KeyMatch[];
}

/** An optimistic write: apply now, run, roll back exactly the touched keys if it fails. */
export async function mutate<R>(c: DocsCache, o: MutateOptions<R>): Promise<R> {
  const before = new Map((o.touches ?? []).map((k) => [k, c.peek(k)] as const));
  o.apply?.(c);
  try {
    const r = await o.run();
    o.settle?.(c, r);
    if (o.invalidate?.length) c.invalidate(...o.invalidate);
    return r;
  } catch (e) {
    // docs_write_unaudited: the write is stored (only its audit row isn't), so what it showed stays.
    if (asConnectError(e).code !== "docs_write_unaudited") for (const [k, v] of before) c.set(k, v);
    throw asConnectError(e);
  }
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
