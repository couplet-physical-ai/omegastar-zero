//! A database per test, the platform router, and request helpers.
//!
//! `TempDb` is defined in core's `server/src/core/testing.ts`.
//! It behaves like the Rust helper: it creates a database named `omz_t_<v7 simple>` beside `OMZ_TEST_DATABASE_URL`.
//! On drop, it ends the test role's own sessions and retries a plain `DROP DATABASE`.
//! The Rust helper used `WITH (FORCE)`. `TempDb` is re-exported here.
//!
//! The Rust harness put the actor directly in request extensions and ran the platform router without auth.
//! Here each request's actor is stored in a `WeakMap` keyed by the `Request`.
//! Middleware reads it before the platform routes.

//! Routes use the composition in `server/src/server/compose.ts`:
//! - matchit's matching;
//! - axum's 405 response with `Allow`;
//! - plain-text extractor rejections;
//! - errors rendered as Rust handlers' `IntoResponse` did.

//! Unmatched routes return an empty 404, as an axum router without fallback does.

//! `partsSpec`, `seeded` and `pair` are `pub(crate)` helpers from Rust's `apis.rs`.
//! `layout.rs` and `plugins.rs` import them.
//! They live here because importing a `*.test.ts` file runs its tests.

import type { Hono, MiddlewareHandler } from "hono";

import {
  Actor,
  type AppState,
  type Config,
  Db,
  type Membership,
  type ModuleSpec,
  newId,
  type OmzEnv,
  uuidFromU128,
} from "../../../core/index.ts";
import { TempDb, testState } from "../../../core/testing.ts";
import { compose, routeTree } from "../../../server/compose.ts";
import { spec } from "../index.ts";

export { TempDb };

/// A parsed JSON value (serde_json's `Value`), loosely typed so tests can index into it.
export type Value = any;

/// The actor of each request sent through an [`App`].
const ACTORS = new WeakMap<Request, Actor>();

export class App {
  constructor(
    readonly state: AppState,
    private readonly router: Hono<OmzEnv>,
  ) {}

  private async dispatch(
    who: Actor,
    method: string,
    uri: string,
    contentType: string | null,
    body: string | Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> | null,
  ): Promise<Response> {
    const headers = new Headers();
    if (contentType !== null) headers.set("content-type", contentType);
    const init: RequestInit & { duplex?: "half" } = { method, headers, body };
    if (body instanceof ReadableStream) init.duplex = "half";
    const request = new Request(`http://localhost${uri}`, init);
    ACTORS.set(request, who);
    return this.router.request(request);
  }

  /// A request whose body is a stream the server pulls as it reads; the answer's status and bytes.
  async streamed(
    who: Actor,
    method: string,
    uri: string,
    contentType: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<[number, Uint8Array]> {
    const response = await this.dispatch(who, method, uri, contentType, body);
    return [response.status, new Uint8Array(await response.arrayBuffer())];
  }

  /// A bodiless request with these headers; the answer as it is.
  async fetch(who: Actor, method: string, uri: string, headers: Record<string, string>): Promise<Response> {
    const request = new Request(`http://localhost${uri}`, { method, headers });
    ACTORS.set(request, who);
    return this.router.request(request);
  }

  /// A request with a raw body; the answer's status, headers and bytes.
  async raw(
    who: Actor,
    method: string,
    uri: string,
    body: [contentType: string, bytes: Uint8Array] | null,
  ): Promise<[number, Headers, Uint8Array]> {
    const response =
      body === null
        ? await this.dispatch(who, method, uri, null, null)
        : await this.dispatch(who, method, uri, body[0], body[1] as Uint8Array<ArrayBuffer>);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return [response.status, response.headers, bytes];
  }

  /// A request with an optional JSON body; the answer's status and its JSON (or its text as a JSON string).
  async send(who: Actor, method: string, uri: string, body: Value | null = null): Promise<[number, Value]> {
    const response =
      body === null || body === undefined
        ? await this.dispatch(who, method, uri, null, null)
        : await this.dispatch(who, method, uri, "application/json", JSON.stringify(body));
    const text = await response.text();
    let value: Value;
    try {
      value = JSON.parse(text);
    } catch {
      value = text;
    }
    return [response.status, value];
  }

  /// The JSON of a request that must succeed (2xx).
  async ok(who: Actor, method: string, uri: string, body: Value | null = null): Promise<Value> {
    const [status, value] = await this.send(who, method, uri, body);
    if (status < 200 || status > 299) {
      throw new Error(`${method} ${uri}: ${status} ${JSON.stringify(value)}`);
    }
    return value;
  }

  async get(who: Actor, uri: string): Promise<Value> {
    return this.ok(who, "GET", uri, null);
  }

  async status(who: Actor, method: string, uri: string, body: Value | null = null): Promise<number> {
    return (await this.send(who, method, uri, body))[0];
  }

  /// The status and error code of a refused request.
  async refusal(who: Actor, method: string, uri: string, body: Value): Promise<[number, string]> {
    const [status, error] = await this.send(who, method, uri, body);
    const code = error?.error?.code;
    return [status, typeof code === "string" ? code : ""];
  }

  /// `(column_name, data_type)` of `omz.<table>` in column order.
  async columns(table: string): Promise<[string, string][]> {
    const rows = await this.state
      .db()
      .pool()
      .unsafe(
        "SELECT column_name::text, data_type::text FROM information_schema.columns " +
          "WHERE table_schema = 'omz' AND table_name = $1 ORDER BY ordinal_position",
        [table],
      );
    return rows.map((r) => [String(r["column_name"]), String(r["data_type"])]);
  }

  /// The audit actions whose target is `LIKE like`, in order.
  async actions(like: string): Promise<string[]> {
    const rows = await this.state
      .db()
      .pool()
      .unsafe("SELECT action FROM omz.audit_log WHERE target LIKE $1 ORDER BY id", [like]);
    return rows.map((r) => String(r["action"]));
  }

  /// Closes the state's pool (Rust dropped it with the test); call before `TempDb.drop`.
  async close(): Promise<void> {
    await this.state.dbIfAttached()?.close();
  }
}

/// Puts each request's actor where the handlers read it (the auth layer's place).
const withActor: MiddlewareHandler<OmzEnv> = async (c, next) => {
  c.set("actor", ACTORS.get(c.req.raw) ?? Actor.anonymous());
  await next();
};

/// The platform module on its own, migrated into the database at `url`, with [`ADA`]'s directory.
/// `others` adds modules beside it, migrated and mounted the same way, with `config`.
export async function app(url: string, others: ModuleSpec[] = [], config?: Config): Promise<App> {
  const state = testState([...others, spec()], config === undefined ? {} : { config });
  await state.attachDb(await Db.connect(url));
  state.setMembership(directory);
  const owners = [...others, spec()].map((module) => ({ app: module.routes(state), gate: undefined }));
  const router = compose(routeTree(owners), () => new Response(null, { status: 404 }), [withActor]);
  return new App(state, router);
}

/// The person in group `/departments/Engineering`, with the email ada@example.com.
export const ADA: string = uuidFromU128(0xadan);

/// [`ADA`] has an email and a group; everyone else has neither.
function directory(_state: AppState, person: string): Promise<Membership> {
  const found: Membership =
    person === ADA
      ? { email: "ada@example.com", groups: ["/departments/Engineering"] }
      : { email: "", groups: [] };
  return Promise.resolve(found);
}

/// A session of [`ADA`] with no roles.
export function ada(): Actor {
  return Actor.user({ id: ADA, email: "ada@example.com", roles: [] });
}

/// An API key of [`ADA`] with no scopes.
export function adaKey(): Actor {
  return Actor.apiKey({ key_id: newId(), owner: ADA, scopes: [] });
}

export function user(roles: string[]): Actor {
  return Actor.user({ id: newId(), email: "someone@example.com", roles: [...roles] });
}

export const API = "/api/v1/platform/apis";
export const X = "/api/v1/x/parts";

// Helpers of the Rust `apis.rs` shared with `layout.rs` and `plugins.rs`.

export function partsSpec(): Value {
  return {
    title: "Parts",
    fields: {
      name: { type: "string", required: true, max: 40 },
      qty: { type: "integer", min: 0, default: 0 },
      kind: { type: "enum", values: ["raw", "made", "gone"], default: "raw" },
      code: { type: "string", sequence: { format: "P-{n}", pad: 3 } },
      owner: { type: "person", default: "$actor" },
      due: { type: "date" },
    },
    rules: {
      unique: [{ name: "by_name", fields: ["name"] }],
      immutable: ["name"],
      transitions: { kind: { initial: ["raw"], allowed: { raw: ["made"], made: ["gone"] } } },
    },
  };
}

/// The `parts` API with bolt (3), nut (1), washer (7) and bolt cap (5).
export async function seeded(platform: App, admin: Actor): Promise<void> {
  await platform.ok(admin, "POST", API, { slug: "parts", spec: partsSpec() });
  for (const [name, qty] of [
    ["bolt", 3],
    ["nut", 1],
    ["washer", 7],
    ["bolt cap", 5],
  ] as const) {
    await platform.ok(admin, "POST", X, { name, qty });
  }
}

export function pair(status: number, code: string): [number, string] {
  return [status, code];
}
