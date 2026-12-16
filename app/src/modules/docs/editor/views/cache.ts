// Shared async lookups (page titles, previews, entities): static paint and the live editor read the same entries,
// so a title resolved during first paint is there synchronously at takeover (no layout shift).
import { useEffect, useSyncExternalStore } from "react";

type Entry<T> = { state: "pending" } | { state: "done"; value: T } | { state: "error" };

const MAX = 2000;
const RETRY_MS = 2000;
const RETRY_CAP_MS = 60_000;
const RETRY_TRIES = 6;
const entries = new Map<string, Entry<unknown>>();
const listeners = new Map<string, Set<() => void>>();
const loaders = new Map<string, () => Promise<unknown>>();
const inflight = new Map<string, object>();
const tries = new Map<string, number>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const views = new Map<string, number>();
const PENDING: Entry<never> = { state: "pending" };
const ERROR: Entry<never> = { state: "error" };

function notify(key: string): void {
  for (const fn of listeners.get(key) ?? []) fn();
}

function forget(key: string): void {
  entries.delete(key);
  loaders.delete(key);
  inflight.delete(key);
  tries.delete(key);
  clearTimeout(timers.get(key));
  timers.delete(key);
}

function set(key: string, e: Entry<unknown>): void {
  entries.delete(key);
  entries.set(key, e);
  if (entries.size > MAX) forget(entries.keys().next().value as string);
  notify(key);
}

function same(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function settle(key: string, value: unknown): void {
  tries.delete(key);
  const cur = entries.get(key);
  if (cur?.state !== "done" || !same(cur.value, value)) set(key, { state: "done", value });
}

/** A failed revalidation keeps the value it had; a failed first load retries with backoff while a view shows it. */
function fail(key: string): void {
  if (entries.get(key)?.state === "done") return;
  if (entries.get(key) !== ERROR) set(key, ERROR);
  const n = (tries.get(key) ?? 0) + 1;
  tries.set(key, n);
  watchOnline();
  if (n > RETRY_TRIES || !views.get(key)) return;
  timers.set(key, setTimeout(() => retryShown(key), Math.min(RETRY_MS * 2 ** (n - 1), RETRY_CAP_MS)));
}

function retryShown(key: string): void {
  timers.delete(key);
  if (views.get(key) && entries.get(key) === ERROR) run(key);
}

const again = new Set<string>();

/** One load per key at a time (a refresh asked meanwhile runs after it); a result after `invalidate` is dropped. */
function run(key: string): void {
  const load = loaders.get(key);
  if (!load) return;
  if (inflight.has(key)) return void again.add(key);
  const token = {};
  inflight.set(key, token);
  const mine = () => inflight.get(key) === token && inflight.delete(key);
  const next = () => again.delete(key) && views.get(key) && run(key);
  load().then(
    (value) => void (mine() && (settle(key, value), next())),
    () => void (mine() && (fail(key), next())),
  );
}

/** The source changed: reload `key` with its loader, keeping the shown value until the new one lands. */
export function refresh(key: string): void {
  if (entries.has(key)) run(key);
}

/** Back online: retry what a view still shows. Listened to only while some view shows a lookup. */
let watching = false;
const onOnline = () => {
  for (const [key, e] of Array.from(entries)) if (e === ERROR && views.get(key)) run(key);
};
function watchOnline(): void {
  if (watching || typeof window === "undefined") return;
  watching = true;
  window.addEventListener("online", onOnline);
}

/** Starts `load` once per key; later callers share the result. */
export function prime<T>(key: string, load: () => Promise<T>): void {
  if (entries.has(key)) return;
  entries.set(key, PENDING);
  loaders.set(key, load);
  run(key);
}

export function peek<T>(key: string): Entry<T> | undefined {
  return entries.get(key) as Entry<T> | undefined;
}

export function invalidate(prefix: string): void {
  for (const key of Array.from(entries.keys())) if (key.startsWith(prefix)) {
    forget(key);
    notify(key);
  }
}

function subscribe(key: string, fn: () => void): () => void {
  let subs = listeners.get(key);
  if (!subs) listeners.set(key, (subs = new Set()));
  subs.add(fn);
  return () => {
    subs.delete(fn);
    if (!subs.size) listeners.delete(key);
  };
}

/** A view of `key` mounts: retry a failure; with `fresh`, the first view refetches a loaded value too. */
function opened(key: string, fresh: boolean): () => void {
  const others = views.get(key) ?? 0;
  views.set(key, others + 1);
  const e = entries.get(key);
  if (e === ERROR || (fresh && !others && e?.state === "done")) run(key);
  return () => {
    const n = (views.get(key) ?? 1) - 1;
    if (n > 0) return void views.set(key, n);
    views.delete(key);
    clearTimeout(timers.get(key));
    timers.delete(key);
    if (views.size || !watching) return;
    watching = false;
    window.removeEventListener("online", onOnline);
  };
}

/** The cached value for `key`, loading it with `load` when absent. `key` null = nothing to load.
 * `fresh`: show the cached value at once and refetch it when a page shows it again (stale-while-revalidate). */
export function useLookup<T>(key: string | null, load: (() => Promise<T>) | null, fresh = false): Entry<T> | undefined {
  const read = () => (key ? (entries.get(key) as Entry<T> | undefined) : undefined);
  // Server rendering (golden HTML, exports) reads the same cache, so static markup matches a cold client.
  const entry = useSyncExternalStore((fn) => (key ? subscribe(key, fn) : () => {}), read, read);
  useEffect(() => {
    if (!key || !load) return;
    if (entries.has(key)) loaders.set(key, load);
    else prime(key, load);
  }, [key, load]);
  const can = !!key && !!load;
  useEffect(() => (key && can ? opened(key, fresh) : undefined), [key, can, fresh]);
  return entry;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
