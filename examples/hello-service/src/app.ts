// The Hello service's routes. Every route under /api/v1/hello comes through the server's proxy,
// which signs the caller into X-Omz-Actor; the SDK middleware checks it.
import {
  type Actor,
  type GuardOptions,
  type Notification,
  type OmzVariables,
  type Person,
  errorBody,
  hasPermission,
  omzHono,
} from "@omegastar-zero/service-sdk";
import { Hono } from "hono";

import { openapi } from "./openapi";
import type { Store } from "./store";

/** A file of the plugin UI, served under /ui/. */
export interface UiFile {
  body: Uint8Array;
  type: string;
}

/** What the app needs from outside: storage, the server (as the module) and the UI files. */
export interface Deps {
  store: Store;
  person(id: string): Promise<Person>;
  notify(notification: Notification): Promise<unknown>;
  ui: Map<string, UiFile>;
  /** HELLO_SIGNING_KEY, the secret the server made for the service. */
  secret?: string;
  verify?: GuardOptions["verify"];
  log?: (line: string) => void;
}

/** The app path of the plugin page, where a greeting's notification leads. */
export const PAGE_PATH = "/p/plugin:service.hello/greetings";

const caller = (actor: Actor) => ({ id: actor.id, email: actor.email, name: actor.name, type: actor.type, permissions: actor.permissions });

export function createApp(deps: Deps): Hono<{ Variables: OmzVariables }> {
  const app = new Hono<{ Variables: OmzVariables }>();
  const guard = (options: GuardOptions = {}) => omzHono({ ...options, verify: deps.verify });
  const log = deps.log ?? ((line: string) => console.log(line));

  app.get("/healthz", (c) => c.json({ ok: true }));
  app.get("/openapi.json", (c) => c.json(openapi));

  // Public (see public_paths in omz-module.json): anyone may call it, signed in or not.
  app.get("/api/v1/hello/ping", guard({ optional: true }), (c) =>
    c.json({ pong: true, signed_in: c.get("actor") !== null, secret_delivered: Boolean(deps.secret) }),
  );

  app.get("/api/v1/hello/greetings", guard({ require: "hello:read" }), async (c) => {
    const actor = c.get("actor") as Actor;
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
    const everyone = hasPermission(actor, "hello:admin");
    const items = await deps.store.list(everyone ? null : actor.id, limit);
    return c.json({ items, next_cursor: null, caller: caller(actor) });
  });

  app.post("/api/v1/hello/greetings", guard({ require: "hello:greet" }), async (c) => {
    const actor = c.get("actor") as Actor;
    const body = (await c.req.json().catch(() => null)) as { to?: unknown; message?: unknown } | null;
    const message = typeof body?.message === "string" ? body.message.trim() : "";
    if (typeof body?.to !== "string" || !message || message.length > 500) {
      return c.json(errorBody("invalid_greeting", "send {to: <person id>, message: <1 to 500 characters>}"), 400);
    }
    const to = await deps.person(body.to).catch(() => null);
    if (!to) return c.json(errorBody("not_found", "no such person", "Pick someone from People."), 404);
    const greeting = await deps.store.add({ from_id: actor.id, from_name: actor.name, to_id: to.id, to_name: to.name, message });
    try {
      await deps.notify({ to: [to.id], title: `${actor.name} says hello`, body: message, url: PAGE_PATH, actor: actor.id, thread: "hello" });
    } catch (error) {
      log(`notification failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return c.json(greeting, 201);
  });

  app.post("/omz/events", guard({ optional: true }), async (c) => {
    const event = (await c.req.json().catch(() => null)) as { type?: string; person_id?: string } | null;
    log(`event ${event?.type ?? "unknown"} person=${event?.person_id ?? "-"}`);
    return c.body(null, 204);
  });

  app.get("/ui/*", (c) => {
    const file = deps.ui.get(c.req.path.slice("/ui/".length));
    if (!file) return c.json(errorBody("not_found", "no such file"), 404);
    return c.body(file.body as Uint8Array<ArrayBuffer>, 200, { "content-type": file.type, "cache-control": "no-cache" });
  });

  return app;
}
