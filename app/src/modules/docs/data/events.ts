// The server's event stream (GET /events, SSE, filtered by access): what changed, by id. Each event invalidates the
// cached reads it touches; pages listen too (a title renamed elsewhere, a new comment). One stream per window while
// Docs is in use; it reconnects with backoff and, after a gap, refetches whatever is on screen.

import type { DocsCache } from "./cache";
import { paths } from "./client";
import type { StreamFactory } from "./transport";
import type { DocSpace, DocsEvent, ListOut, SpaceTree } from "./types";

export type EventListener = (e: DocsEvent) => void;

export const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

/** The space key for a space id, from what is cached (page events carry only the id). */
export type KeyOf = (spaceId: string | undefined) => string | null;

/** The cached reads an event makes stale. */
export function staleKeys(e: DocsEvent, keyOf: KeyOf = () => null): (string | RegExp)[] {
  const page = e.page_id ?? null;
  const space = e.space_key ?? keyOf(e.space_id);
  const out: (string | RegExp)[] = [];
  const tree = () => space && out.push(paths.tree(space));
  const pageKeys = (id: string) => out.push(paths.page(id), paths.versions(id), paths.attachments(id), paths.backlinks(id), paths.children(id), paths.pageAccess(id));
  switch (e.type) {
    case "tree":
      tree();
      if (space) out.push(paths.space(space), new RegExp(`^/trash(\\?|$)`));
      if (page) out.push(paths.page(page), paths.ancestors(page));
      out.push(/^\/recent/, paths.starred());
      break;
    case "page":
      // Content reaches open pages through their room; only the history list follows it.
      if (page && e.op === "content") out.push(paths.versions(page));
      if (page && e.op !== "content") pageKeys(page);
      if (e.op === "trashed" || e.op === "restored" || e.op === "deleted") tree();
      if (e.op !== "content") out.push(/^\/recent/, paths.starred());
      break;
    case "comment":
      if (page) out.push(paths.comments(page), new RegExp(`^${paths.comments(page)}\\?`));
      break;
    case "notification":
      out.push(/^\/notifications/, paths.me());
      break;
    case "access":
      if (page) pageKeys(page);
      tree();
      out.push(paths.spaces(), /^\/spaces\/[^/]+\/access/);
      break;
    case "space":
      out.push(paths.spaces(), paths.me());
      if (space) out.push(paths.space(space), paths.spaceAccess(space));
      if (space && e.op === "access") tree();
      break;
    case "resync":
      out.push(/.*/);
      break;
  }
  return out;
}

/** An SSE frame as a Docs event: `docs` frames carry the event in their data; `ready` and `resync` are their own. */
export function parseEvent(type: string, data: string): DocsEvent | null {
  if (type === "ready" || type === "resync") return { type };
  let body: unknown = null;
  try {
    body = data ? JSON.parse(data) : {};
  } catch {
    return null;
  }
  if (!body || typeof body !== "object") return null;
  const o = body as Record<string, unknown>;
  return typeof o.type === "string" ? (o as unknown as DocsEvent) : null;
}

export type StreamStatus = "off" | "connecting" | "live" | "retrying";

export class DocsEvents {
  private users = 0;
  private close: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private tries = 0;
  private lastId: string | null = null;
  private listeners = new Set<EventListener>();
  private statusFns = new Set<(s: StreamStatus) => void>();
  private readyBefore = false;
  status: StreamStatus = "off";

  constructor(
    private cache: DocsCache,
    private stream: () => StreamFactory,
    private wait: (ms: number, fn: () => void) => ReturnType<typeof setTimeout> = (ms, fn) => setTimeout(fn, ms),
  ) {}

  /** A space id's key from the cached space list (or a cached tree's header). */
  private keyOf(id: string | undefined): string | null {
    if (!id) return null;
    const list = this.cache.peek<ListOut<DocSpace>>(paths.spaces());
    const hit = list?.items.find((s) => s.id === id);
    if (hit) return hit.key;
    for (const k of this.cache.keys()) {
      const t = /^\/spaces\/[^/]+\/tree$/.test(k) ? this.cache.peek<SpaceTree>(k) : undefined;
      if (t?.space.id === id) return t.space.key;
    }
    return null;
  }

  /** Keep the stream open while the caller is mounted; returns release. */
  use(): () => void {
    if (this.users++ === 0) this.connect();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (--this.users === 0) this.stop();
    };
  }

  on(fn: EventListener): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  onStatus(fn: (s: StreamStatus) => void): () => void {
    this.statusFns.add(fn);
    return () => void this.statusFns.delete(fn);
  }

  private setStatus(s: StreamStatus) {
    this.status = s;
    for (const f of this.statusFns) f(s);
  }

  /** One event, as if the server sent it (also what the stream calls). */
  emit(e: DocsEvent) {
    // A `ready` after a gap: no replay, so whatever is on screen may be behind.
    if (e.type === "ready") {
      if (this.readyBefore) this.cache.invalidate(/.*/);
      this.readyBefore = true;
    }
    const keys = staleKeys(e, (id) => this.keyOf(id));
    if (keys.length) this.cache.invalidate(...keys);
    for (const f of Array.from(this.listeners)) f(e);
  }

  private connect() {
    this.setStatus(this.tries ? "retrying" : "connecting");
    this.close = this.stream()(
      {
        open: () => {
          this.tries = 0;
          this.setStatus("live");
        },
        event: (type, data, id) => {
          if (id) this.lastId = id;
          const e = parseEvent(type, data);
          if (e) this.emit(e);
        },
        closed: () => {
          this.close = null;
          if (this.users > 0) this.retry();
          else this.setStatus("off");
        },
      },
      this.lastId,
    );
  }

  private retry() {
    const ms = BACKOFF_MS[Math.min(this.tries++, BACKOFF_MS.length - 1)];
    this.setStatus("retrying");
    this.timer = this.wait(ms! + Math.round(Math.random() * ms! * 0.2), () => {
      this.timer = null;
      if (this.users > 0) this.connect();
    });
  }

  private stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const c = this.close;
    this.close = null;
    c?.();
    this.setStatus("off");
  }
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
