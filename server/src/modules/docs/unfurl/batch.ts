/**
 * `POST /api/v1/docs/unfurl/batch`: distinct URLs under one deadline,
 * internal links in the request's own task and public pages fetched concurrently.
 */

import { type AppState, compareUtf8, OmzError } from "../../../core/index.ts";

import type { Caller } from "../caller.ts";
import { Semaphore } from "../sync.ts";
import type { Policy } from "./fetch.ts";
import {
  BATCH_CONCURRENCY,
  BATCH_DEADLINE,
  type LinkPreview,
  MAX_BATCH,
  MAX_DISTINCT,
  MAX_UNFURL_URL,
  configDomain,
  internal,
  previewFor,
  utf8Length,
} from "./index.ts";

export function tooMany(message: string): OmzError {
  return OmzError.badRequest("docs_too_many_urls", message);
}

/** The distinct URLs of a batch, at most 100 entries and 20 distinct (sorted as a `BTreeSet`). */
export function distinct(urls: readonly string[]): string[] {
  if (urls.length > MAX_BATCH) {
    throw tooMany(`at most ${MAX_BATCH} urls`);
  }
  const set = [...new Set(urls)].toSorted(compareUtf8);
  if (set.length > MAX_DISTINCT) {
    throw tooMany(`at most ${MAX_DISTINCT} distinct urls`);
  }
  return set;
}

/**
 * Distinct URLs share one deadline. Internal links run serially in the request task.
 * Public fetches run concurrently, at most 6 at a time.
 * A public fetch past the deadline continues and may warm the cache.
 * Abort cancels internal reads.
 */
export async function previews(
  state: AppState,
  caller: Caller,
  policy: Policy,
  urls: string[],
  signal?: AbortSignal,
): Promise<Map<string, LinkPreview | null>> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DeadlinePassed()), BATCH_DEADLINE);
  const stop = signal === undefined ? deadline.signal : AbortSignal.any([deadline.signal, signal]);
  try {
    const domain = configDomain(state);
    const inner: string[] = [];
    const outer: string[] = [];
    for (const u of urls) {
      (readsDb(domain, u) ? inner : outer).push(u);
    }
    const gate = new Semaphore(BATCH_CONCURRENCY);
    const tasks = outer.map((u) => [u, spawnOne(state, caller, policy, gate, u)] as const);
    const out = new Map<string, LinkPreview | null>();
    for (const u of inner) {
      const work = previewFor(state, caller, policy, u, stop).catch(() => null);
      const done = await within(work, stop);
      out.set(u, done.ok ? done.value : null);
    }
    for (const [u, task] of tasks) {
      const done = await within(task, stop);
      out.set(u, done.ok ? done.value : null);
    }
    return out;
  } finally {
    clearTimeout(timer);
  }
}

/** The reason the batch deadline aborts its internal reads with. */
class DeadlinePassed extends Error {
  constructor() {
    super("the batch deadline passed");
    this.name = "DeadlinePassed";
  }
}

// `timeout_at(deadline, work)`: the result when `work` settles before `stop` aborts. Past it, the work is still
// polled once, so a task that already finished counts (a macrotask runs after every settled promise's callbacks).
async function within<T>(work: Promise<T>, stop: AbortSignal): Promise<{ ok: true; value: T } | { ok: false }> {
  const settled = work.then((value) => ({ ok: true as const, value }));
  let onAbort: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<{ ok: false }>((resolve) => {
    if (stop.aborted) {
      timer = setTimeout(() => resolve({ ok: false }), 0);
      return;
    }
    onAbort = () => {
      timer = setTimeout(() => resolve({ ok: false }), 0);
    };
    stop.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([settled, expired]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) stop.removeEventListener("abort", onAbort);
  }
}

// A link into this server the database answers (other URLs are a web fetch or a plain link, no connection).
export function readsDb(domain: string | null, url: string): boolean {
  const trimmed = url.trim();
  if (utf8Length(trimmed) > MAX_UNFURL_URL) {
    return false;
  }
  const link = internal(domain, trimmed);
  return link !== null && link.page !== null;
}

function spawnOne(
  state: AppState,
  caller: Caller,
  policy: Policy,
  gate: Semaphore,
  url: string,
): Promise<LinkPreview | null> {
  return (async () => {
    // `acquire_owned().await.ok()`: a closed gate still runs the preview.
    const permit = await gate.acquire().catch(() => null);
    try {
      return await previewFor(state, caller, policy, url);
    } catch {
      return null;
    } finally {
      permit?.release();
    }
  })();
}
