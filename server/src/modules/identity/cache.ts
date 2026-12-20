import { LRUCache } from "lru-cache";

import { logger } from "../../core/index.ts";

const log = logger("omz_identity");
/// Keys kept at most, far more people than one server signs in; the least recently used key goes first.
const MAX_KEYS = 10_000;

/// Values by key for a fixed time, loaded on a miss (lru-cache's `fetch`).
/// Requests that miss the same key at the same time share one load.
/// With `staleMs`, a value past its time is still served for that long,
/// while one load refreshes it in the background (lru-cache's `allowStale`).
/// An older value waits for its load, as a miss does.
/// A failed refresh keeps the old value, logged once, and the next request tries again.
/// `forget` and `clear` during a load drop its result: the waiting requests load again,
/// so a value read before a change is never kept after it.
/// The cache keeps its own copy of every value and hands out copies, as `V: Clone` did in Rust.
export class LoadingCache<V extends object, C> {
  // The load's context is typed `unknown` for lru-cache: its option types depend on the context type,
  // which a generic `C` cannot resolve. Only `get` passes one, always a `C`.
  readonly #cache: LRUCache<string, V, unknown>;
  readonly #staleMs: number;
  /// Counts `forget` and `clear` calls: a request that saw one while it waited loads again.
  #changes = 0;
  /// Values whose refresh failed and was logged, so each one is logged once.
  readonly #logged = new WeakSet<V>();

  /// `perf` is the clock, `performance` unless a test gives its own.
  constructor(load: (key: string, context: C) => Promise<V>, ttlMs: number, perf?: { now(): number }, staleMs = 0) {
    this.#staleMs = staleMs;
    this.#cache = new LRUCache<string, V, unknown>({
      max: MAX_KEYS,
      ttl: ttlMs,
      // A failed refresh puts the old value back instead of dropping it.
      noDeleteOnFetchRejection: true,
      // A load aborted by `forget` or `clear` answers no value (or the expired one) instead of failing.
      allowStaleOnFetchAbort: true,
      fetchMethod: (key, held, { context }) => this.#load(load, key, held, context as C),
      // A test clock is read on every check: lru-cache would otherwise reuse a reading for 1 ms of real time.
      ...(perf === undefined ? {} : { perf, ttlResolution: 0 }),
    });
  }

  async get(key: string, context: C): Promise<V> {
    for (;;) {
      const seen = this.#changes;
      const value = await this.#cache.fetch(key, { context, allowStale: this.#servesStale(key) });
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

  /// Whether a value of `key` past its time may still be served while it is refreshed: up to `staleMs` later.
  #servesStale(key: string): boolean {
    return this.#staleMs > 0 && this.#cache.getRemainingTTL(key) > -this.#staleMs;
  }

  /// Runs `load`, logging the first failed refresh of the value `held`.
  async #load(load: (key: string, context: C) => Promise<V>, key: string, held: V | undefined, context: C): Promise<V> {
    try {
      return await load(key, context);
    } catch (error) {
      if (held !== undefined && !this.#logged.has(held)) {
        this.#logged.add(held);
        log.warn("cache refresh failed, the cached value stays", { key, error });
      }
      throw error;
    }
  }
}
