// The `proxmox.*` routes: the live view, its event stream, and the OpenAPI document of every operation.

import { Hono } from "hono";
import type { Context } from "hono";

import {
  type AppState,
  actorOf,
  json,
  jsonText,
  OmzError,
  type OmzEnv,
  pathParam,
  queryParams,
} from "../../core/index.ts";
import {
  enroll,
  enrollCode,
  enrollScript,
  hostAdd,
  hostList,
  hostRemove,
  hostTest,
  settingsGet,
  settingsPut,
} from "./admin.ts";
import { live } from "./live.ts";
import type { Event, Live } from "./live.ts";
import { history, journal, taskList, taskLog } from "./logs.ts";
import {
  GuestParamsSchema,
  alertWire,
  guestWire,
  nodeDetailWire,
  nodeWire,
  overviewWire,
  storageWire,
} from "./model.ts";
import type { AlertCleared, Guest, GuestParams } from "./model.ts";

type C = Context<OmzEnv>;

export const READ = "proxmox:read";
export const ADMIN = "proxmox:admin";

/** A tokio broadcast channel's capacity: a stream further behind than this gets a fresh snapshot. */
const BUFFER = 1024;
/** axum's default SSE keep-alive: an empty comment 15 s after the last frame. */
const KEEP_ALIVE_MS = 15_000;
const KEEP_ALIVE = ":\n\n";

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/proxmox/overview", (c) => overview(state, c));
  app.get("/api/v1/proxmox/events", (c) => events(state, c));
  app.get("/api/v1/proxmox/nodes/:id", (c) => nodeGet(state, c));
  app.get("/api/v1/proxmox/guests", (c) => guestList(state, c));
  app.get("/api/v1/proxmox/storage", (c) => storageList(state, c));
  app.get("/api/v1/proxmox/alerts", (c) => alertList(state, c));
  app.get("/api/v1/proxmox/history", (c) => history(state, c));
  app.get("/api/v1/proxmox/tasks", (c) => taskList(state, c));
  app.get("/api/v1/proxmox/tasks/:node/:upid/log", (c) => taskLog(state, c));
  app.get("/api/v1/proxmox/journal", (c) => journal(state, c));
  app.get("/api/v1/proxmox/settings", (c) => settingsGet(state, c));
  app.put("/api/v1/proxmox/settings", (c) => settingsPut(state, c));
  app.get("/api/v1/proxmox/hosts", (c) => hostList(state, c));
  app.post("/api/v1/proxmox/hosts", (c) => hostAdd(state, c));
  app.delete("/api/v1/proxmox/hosts/:id", (c) => hostRemove(state, c));
  app.post("/api/v1/proxmox/hosts/:id/test", (c) => hostTest(state, c));
  app.post("/api/v1/proxmox/enroll-codes", (c) => enrollCode(state, c));
  app.get("/api/v1/proxmox/enroll.sh", (c) => enrollScript(state, c));
  app.post("/api/v1/proxmox/enroll", (c) => enroll(state, c));
  return app;
}

export function notFound(what: string): OmzError {
  return OmzError.notFound(what);
}

export async function overview(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  return json(c, overviewWire(live(state).overview()));
}

/** One SSE frame as axum writes it: `event: <name>\ndata: <json>\n\n`. */
function sse(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${jsonText(data)}\n\n`;
}

export function frame(shared: Live, event: Event): string {
  switch (event.kind) {
    case "Snapshot":
      return sse("snapshot", overviewWire(shared.overview()));
    case "Node":
      return sse("node", nodeWire(event.node));
    case "Guest":
      return sse("guest", guestWire(event.guest));
    case "Alert":
      return sse("alert", alertWire(event.alert));
    case "Cleared": {
      const cleared: AlertCleared = { id: event.id };
      return sse("alert_cleared", cleared);
    }
  }
}

/**
 * What one stream has not sent yet, with tokio broadcast's lag rule: past {@link BUFFER} events the oldest go,
 * and the next read is a `Snapshot` before the events kept.
 */
export class Backlog {
  private readonly queue: Event[] = [];
  private lagged = false;
  private waiter: (() => void) | null = null;

  constructor(private readonly capacity: number = BUFFER) {}

  push(event: Event): void {
    this.queue.push(event);
    if (this.queue.length > this.capacity) {
      this.queue.shift();
      this.lagged = true;
    }
    const wake = this.waiter;
    this.waiter = null;
    wake?.();
  }

  /** The next event, or null when none is waiting. */
  take(): Event | null {
    if (this.lagged) {
      this.lagged = false;
      return { kind: "Snapshot" };
    }
    return this.queue.shift() ?? null;
  }

  /** Resolves on the next push, or after `ms`. */
  wait(ms: number): { done: Promise<void>; cancel: () => void } {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = new Promise<void>((resolve) => {
      this.waiter = resolve;
      timer = setTimeout(resolve, ms);
    });
    return {
      done,
      cancel: () => {
        clearTimeout(timer);
        const wake = this.waiter;
        this.waiter = null;
        wake?.();
      },
    };
  }
}

export async function events(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  const shared = live(state);
  const backlog = new Backlog();
  const unsubscribe = shared.subscribe((event) => backlog.push(event));
  const first = frame(shared, { kind: "Snapshot" });
  const encoder = new TextEncoder();
  let pending: { done: Promise<void>; cancel: () => void } | null = null;
  let closed = false;
  const stop = (): void => {
    if (closed) return;
    closed = true;
    unsubscribe();
    pending?.cancel();
  };
  const signal = c.req.raw.signal;
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controller.enqueue(encoder.encode(first));
        // A client that went away stops listening even if the stream is never read again.
        const gone = (): void => {
          stop();
          try {
            controller.close();
          } catch {
            // Already closed or cancelled.
          }
        };
        if (signal.aborted) gone();
        else signal.addEventListener("abort", gone, { once: true });
      },
      async pull(controller) {
        for (;;) {
          if (closed) return;
          const event = backlog.take();
          if (event !== null) {
            controller.enqueue(encoder.encode(frame(shared, event)));
            return;
          }
          const started = performance.now();
          pending = backlog.wait(KEEP_ALIVE_MS);
          await pending.done;
          pending = null;
          if (closed) return;
          const next = backlog.take();
          if (next !== null) {
            controller.enqueue(encoder.encode(frame(shared, next)));
            return;
          }
          if (performance.now() - started >= KEEP_ALIVE_MS) {
            controller.enqueue(encoder.encode(KEEP_ALIVE));
            return;
          }
        }
      },
      cancel() {
        stop();
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}

export async function nodeGet(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const id = pathParam(c, "id");
  actor.require(READ);
  const detail = live(state).nodeDetail(id);
  if (detail === null) throw notFound("node");
  return json(c, nodeDetailWire(detail));
}

function matchesQuery(guest: Guest, query: string): boolean {
  const q = query.trim().toLowerCase();
  return (
    q === "" ||
    guest.name.toLowerCase().includes(q) ||
    String(guest.vmid) === q ||
    guest.tags.some((tag) => tag.toLowerCase() === q)
  );
}

/** The guests that pass every filter given. */
export function filterGuests(guests: Guest[], params: GuestParams): Guest[] {
  return guests
    .filter((g) => params.node == null || g.node === params.node)
    .filter((g) => params.type == null || g.type === params.type)
    .filter((g) => params.status == null || g.status === params.status)
    .filter((g) => params.q == null || matchesQuery(g, params.q));
}

export async function guestList(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const params: GuestParams = queryParams(c, GuestParamsSchema);
  actor.require(READ);
  return json(c, filterGuests(live(state).guests(), params).map(guestWire));
}

export async function storageList(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  return json(c, live(state).storage().map(storageWire));
}

export async function alertList(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  return json(c, live(state).alerts().map(alertWire));
}

