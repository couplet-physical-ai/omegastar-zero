import { LRUCache } from "lru-cache";

/// Values by key for a fixed time, loaded on a miss (lru-cache's `fetch`).
/// Requests that miss the same key at the same time share one load.
/// `forget` and `clear` during a load drop its result: the waiting requests load again,
/// so a value read before a change is never kept after it.
/// The cache keeps its own copy of every value and hands out copies, as `V: Clone` did in Rust.
export class LoadingCache<V extends {}, C> {
  // The load's context is typed `unknown` for lru-cache: its option types depend on the context type,
  // which a generic `C` cannot resolve. Only `get` passes one, always a `C`.
  readonly #cache: LRUCache<string, V, unknown>;
  /// Counts `forget` and `clear` calls: a request that saw one while it waited loads again.
  #changes = 0;

  /// `perf` is the clock, `performance` unless a test gives its own.
  constructor(load: (key: string, context: C) => Promise<V>, ttlMs: number, perf?: { now(): number }) {
    this.#cache = new LRUCache<string, V, unknown>({
      ttl: ttlMs,
      ttlAutopurge: true,
      // A load aborted by `forget` or `clear` answers no value (or the expired one) instead of failing.
      allowStaleOnFetchAbort: true,
      fetchMethod: (key, _stale, { context }) => load(key, context as C),
      // A test clock is read on every check: lru-cache would otherwise reuse a reading for 1 ms of real time.
      ...(perf === undefined ? {} : { perf, ttlResolution: 0 }),
    });
  }

  async get(key: string, context: C): Promise<V> {
    for (;;) {
      const seen = this.#changes;
      const value = await this.#cache.fetch(key, { context });
      if (value !== undefined && seen === this.#changes) return structuredClone(value);
    }
  }

  /// Keeps `value` as if it had just been loaded, for `ttlMs` when given.
  put(key: string, value: V, ttlMs?: number): void {
    this.#cache.set(key, structuredClone(value), ttlMs === undefined ? {} : { ttl: ttlMs });
  }

  forget(key: string): void {
    this.#changes += 1;
    this.#cache.delete(key);
  }

  clear(): void {
    this.#changes += 1;
    this.#cache.clear();
  }
}
