// nollm-ignore-file: verbatim Folio port, core 1aa006b
/**
 * Process-wide caches and limits (keys are URLs; values are public web data, never per-caller): web previews
 * (LRU 2000, 24 h / 1 h), images (LRU 128, bodies at most 512 KB), single-flight page fetches, per-person limits.
 * They live in the server's state, so each test server has its own.
 */

import { LRUCache } from "lru-cache";

import type { AppState } from "../../../core/index.ts";

import { type WatchReceiver, type WatchSender, watch } from "../sync.ts";
import type { Image, Policy } from "./fetch.ts";
import type { SafeUrl } from "./policy.ts";
import { Budget, preview, type WebPreview } from "./web.ts";

export const WEB_ENTRIES = 2000;
export const IMAGE_ENTRIES = 128;
export const MAX_CACHED_IMAGE_BYTES = 512 << 10;
const POSITIVE_TTL = 24 * 60 * 60 * 1000; // ms
const NEGATIVE_TTL = 60 * 60 * 1000; // ms
const WINDOW = 60 * 1000; // ms
const MAX_LIMITED_KEYS = 5000;

/**
 * A bounded least-recently-used map with a time-to-live per entry (lru-cache, read with the caller's clock).
 * `get` answers `undefined` for a miss (Rust `None`), so a stored `null` stays a hit.
 */
export class Lru<V> {
  // The `now` of the current call: lru-cache reads time through `perf.now()`.
  private clock = 0;
  // Values are boxed: lru-cache stores no `undefined`/`null`, and a cached `null` (a failure) is a hit here.
  private readonly cache: LRUCache<string, { value: V }>;

  constructor(cap: number) {
    this.cache = new LRUCache<string, { value: V }>({
      max: Math.max(cap, 1),
      perf: { now: () => this.clock },
      // Read the clock on every check (no 1 ms debounce timer); no purge timers; expired entries are misses.
      ttlResolution: 0,
      ttlAutopurge: false,
      allowStale: false,
      updateAgeOnGet: false,
    });
  }

  get(key: string, now: number): V | undefined {
    this.clock = now;
    return this.cache.get(key)?.value;
  }

  put(key: string, value: V, ttl: number, now: number): void {
    this.clock = now;
    this.cache.set(key, { value }, { ttl });
  }

  len(): number {
    return this.cache.size;
  }

  isEmpty(): boolean {
    return this.cache.size === 0;
  }
}

/** Whose per-minute window a fetch counts in: a person id, a rate-limit key and never an access key. */
export type Who = string;

/** Sliding one-minute windows per caller (bounded: past the cap, idle keys are dropped first). */
export class Limiter {
  private hits = new Map<Who, number[]>();

  /** Records one hit for `key` unless it already had `limit` in the last minute. */
  allow(key: Who, limit: number, now: number): boolean {
    if (this.hits.size >= MAX_LIMITED_KEYS && !this.hits.has(key)) {
      this.sweep(now);
    }
    let q = this.hits.get(key);
    if (q === undefined) {
      q = [];
      this.hits.set(key, q);
    }
    while (q.length > 0 && now - (q[0] ?? 0) >= WINDOW) {
      q.shift();
    }
    if (q.length >= limit) {
      return false;
    }
    q.push(now);
    return true;
  }

  // Memory stays bounded even with more active callers than the cap: then the windows restart.
  private sweep(now: number): void {
    for (const [key, q] of this.hits) {
      const last = q[q.length - 1];
      if (!(last !== undefined && now - last < WINDOW)) {
        this.hits.delete(key);
      }
    }
    if (this.hits.size >= MAX_LIMITED_KEYS) {
      this.hits.clear();
    }
  }
}

type Shared = WebPreview | null;
/** `watch::Receiver<Option<Shared>>`: `undefined` until the fetch is done. */
type Flight = WatchReceiver<Shared | undefined>;

/** The key of the caches in the server state's extensions. */
const EXTENSION = Symbol("docs.unfurl.caches");

/** The caches of `state`'s server. */
export function caches(state: AppState): Caches {
  return state.extension(EXTENSION, () => new Caches());
}

type Start = { kind: "Hit"; hit: Shared } | { kind: "Wait"; flight: Flight } | { kind: "Limited" };

/** A fetch's policy and the host names it must never reach. */
export interface Reach {
  policy: Policy;
  blocked: string[];
}

/** The server's unfurl caches and limits. */
export class Caches {
  private readonly web = new Lru<Shared>(WEB_ENTRIES);
  private readonly images = new Lru<Image | null>(IMAGE_ENTRIES);
  private readonly flights = new Map<string, Flight>();
  private readonly pageLimits = new Limiter();
  private readonly imageLimits = new Limiter();

  /**
   * The web preview of `u`: cached, or fetched once for every concurrent caller (the fetch runs on and warms
   * the cache even when its callers stop waiting). `null`: refused, failed, empty, or past `who`'s `limit`
   * per minute. An aborted `signal` ends this caller's wait (as dropping its Rust future did); the fetch runs on.
   */
  async webPreview(u: SafeUrl, reach: Reach, who: Who, limit: number, signal?: AbortSignal): Promise<Shared> {
    const start = this.start(u, reach, who, limit);
    switch (start.kind) {
      case "Hit":
        return start.hit;
      case "Wait":
        return await wait(start.flight, signal);
      case "Limited":
        return null;
    }
  }

  // Lock order (Rust): flights, then web or page_limits; one JS turn needs no locks.
  private start(u: SafeUrl, reach: Reach, who: Who, limit: number): Start {
    const hit = this.web.get(u.key, performance.now());
    if (hit !== undefined) {
      return { kind: "Hit", hit };
    }
    const flying = this.flights.get(u.key);
    if (flying !== undefined) {
      return { kind: "Wait", flight: flying.clone() };
    }
    if (!this.pageLimits.allow(who, limit, performance.now())) {
      return { kind: "Limited" };
    }
    const [tx, rx] = watch<Shared | undefined>(undefined);
    this.flights.set(u.key, rx);
    // `tokio::spawn`: the fetch runs on whether or not anyone still waits.
    void this.run(u.key, reach, tx);
    return { kind: "Wait", flight: rx.clone() };
  }

  private async run(key: string, reach: Reach, tx: WatchSender<Shared | undefined>): Promise<void> {
    let out: Shared;
    try {
      out = await preview(reach.policy, key, reach.blocked, Budget.page());
    } catch {
      out = null;
    }
    const ttl = out !== null ? POSITIVE_TTL : NEGATIVE_TTL;
    this.web.put(key, out, ttl, performance.now());
    this.flights.get(key)?.close();
    this.flights.delete(key);
    tx.sendReplace(out);
    tx.close();
  }

  /** A cached proxy answer for the exact signed `url`: `null` means it failed recently, `undefined` not cached. */
  cachedImage(url: string): Image | null | undefined {
    return this.images.get(url, performance.now());
  }

  /** Counts one image fetch for `who`; false past `limit` in the last minute. */
  allowImage(who: Who, limit: number): boolean {
    return this.imageLimits.allow(who, limit, performance.now());
  }

  /** Keeps a proxy answer for the exact signed `url` (only bodies of at most 512 KB; failures for an hour). */
  remember(url: string, image: Image | null): void {
    if (image !== null && image.bytes.length > MAX_CACHED_IMAGE_BYTES) {
      return;
    }
    const ttl = image !== null ? POSITIVE_TTL : NEGATIVE_TTL;
    this.images.put(url, image, ttl, performance.now());
  }
}

async function wait(rx: Flight, signal?: AbortSignal): Promise<Shared> {
  try {
    for (;;) {
      const done = rx.borrowAndUpdate();
      if (done !== undefined) {
        return done;
      }
      if (!(await rx.changed(signal))) {
        return rx.borrow() ?? null;
      }
    }
  } finally {
    rx.close();
  }
}
