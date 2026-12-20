//! Test harness for the Access module. It creates a database for each test.
//! The state includes Access, People and Notify, with routes behind an authenticator.
//! It starts a local server and seeds the user cache.

import { afterEach, beforeEach } from "bun:test";
import { Hono } from "hono";

import {
  AppState,
  type Config,
  Db,
  emptyOpenApi,
  type ModuleSpec,
  type OmzEnv,
  onError,
  uuidSimple,
  websocket,
} from "../../core/index.ts";
import { TempDb as CoreTempDb } from "../../core/testing.ts";
import { spec as notifySpec } from "../notify/index.ts";
import { authenticator, USERS } from "./auth.ts";
import { spec } from "./index.ts";
import { Enabled } from "./kc.ts";
import { announce, announced, withdraw } from "./modules.ts";

/// A database of its own for one test, created next to `OMZ_TEST_DATABASE_URL`.
/// `drop()` removes it. When a test throws first, `await using` disposes of it,
/// so failing tests leave nothing behind on the PostgreSQL server (Rust's `Drop`).
export class TempDb implements AsyncDisposable {
  #removed = false;

  private constructor(private readonly inner: CoreTempDb) {}

  /// Returns `null` when `OMZ_TEST_DATABASE_URL` is unset and writes a note to stderr.
  /// The test then returns early.
  static async create(): Promise<TempDb | null> {
    const inner = await CoreTempDb.create();
    return inner === null ? null : new TempDb(inner);
  }

  get name(): string {
    return this.inner.name;
  }

  get url(): string {
    return this.inner.url;
  }

  async drop(): Promise<void> {
    this.#removed = true;
    await this.inner.drop();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#removed) return;
    this.#removed = true;
    try {
      await this.inner.drop();
    } catch (error) {
      process.stderr.write(`left ${this.inner.name} behind: ${String(error)}\n`);
    }
  }
}

export function people(): ModuleSpec {
  return {
    id: "people",
    name: "People",
    defaultEnabled: true,
    migrations: null,
    routes: () => new Hono<OmzEnv>(),
    openapi: emptyOpenApi,
  };
}

/// A state with the Access, People and Notify modules, attached to `db`.
export function state(config: Config, db: TempDb): Promise<AppState> {
  return stateWith(config, db, [spec(), people(), notifySpec()]);
}

/// A state with only `modules`, whose permissions then make up the roles.
export async function stateWith(config: Config, db: TempDb, modules: ModuleSpec[]): Promise<AppState> {
  const made = AppState.new(config, modules, authenticator());
  await made.attachDb(await Db.connect(db.url));
  return made;
}

/// The module's routes behind the authenticator, as the server mounts them.
export function app(appState: AppState): Hono<OmzEnv> {
  const router = new Hono<OmzEnv>();
  router.onError(onError);
  router.use("*", async (c, next) => {
    // A failed authentication throws, and `onError` answers with the error, as `error.into_response()`.
    c.set("actor", await appState.authenticator()(appState, c.req.raw.headers));
    await next();
  });
  router.route("/", spec().routes(appState));
  // An axum `Router` without a fallback answers an unknown route with an empty 404.
  router.notFound((c) => c.body(null, 404));
  return router;
}

/// Serves `router` on a free local port and returns its `http://` origin.
export function serve(router: Hono<OmzEnv>): string {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: router.fetch, websocket });
  // Like the spawned task in Rust, the server lives until the process ends, without keeping it alive.
  server.unref();
  return `http://127.0.0.1:${server.port}`;
}

/// Puts a user in the one-minute cache, as if Keycloak had just been asked.
export function remember(id: string, roles: readonly string[], enabled: Enabled): void {
  USERS.put(
    id,
    {
      email: `${uuidSimple(id)}@example.com`,
      name: "Ada Lovelace",
      enabled: enabled === Enabled.Yes,
      roles: [...roles],
      photo: true,
    },
    600_000,
  );
}

/// A JSON value as serde_json's `Value`: `null` for an empty body, a string for a body that is not JSON.
// oxlint-disable-next-line no-explicit-any
export type Value = any;

const MAX_BODY = 1 << 20;

/// serde_json's `value[key][index]…`: the value at `path`, or `null` when any step is missing.
export function at(value: Value, ...path: (string | number)[]): Value {
  let here: Value = value;
  for (const step of path) {
    if (here === null || typeof here !== "object") return null;
    if (typeof step === "number" ? !Array.isArray(here) : Array.isArray(here)) return null;
    const next: Value = (here as Record<string | number, Value>)[step];
    if (next === undefined || !Object.hasOwn(here as object, step)) return null;
    here = next;
  }
  return here;
}

/// A header map holding one header.
export function header(name: string, value: string): Headers {
  return new Headers([[name, value]]);
}

/// The first value of query parameter `key` in the absolute URL `location`.
export function queryValue(location: string, key: string): string | undefined {
  return new URL(location).searchParams.get(key) ?? undefined;
}

/// The status and body text of a response, as `to_bytes` and `String::from_utf8_lossy` read it.
export async function text(response: Response): Promise<[number, string]> {
  return [response.status, new TextDecoder().decode(await response.arrayBuffer())];
}

/// What `promise` rejected with; fails when it resolved.
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected an error, got a value");
}

/// Sends one request to `app` in process and returns its status, headers and body.
export async function call(
  router: Hono<OmzEnv>,
  method: string,
  uri: string,
  headers: readonly (readonly [string, string])[],
  body?: Value,
): Promise<[number, Headers, Value]> {
  const request = new Headers();
  for (const [name, value] of headers) {
    request.append(name, value);
  }
  let payload: string | undefined;
  if (body !== undefined) {
    request.set("content-type", "application/json");
    payload = JSON.stringify(body);
  }
  const response = await router.request(uri, { method, headers: request, body: payload });
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_BODY) {
    throw new Error(`length limit exceeded: ${bytes.length} bytes`);
  }
  let value: Value = null;
  if (bytes.length > 0) {
    const decoded = new TextDecoder().decode(bytes);
    try {
      value = JSON.parse(decoded);
    } catch {
      value = decoded;
    }
  }
  return [response.status, response.headers, value];
}

/// Runs every test of the calling file with no announced modules.
/// The catalog is process-wide, so another test file in the same process may have announced some.
/// They come back after each test.
export function withoutAnnouncedModules(): void {
  let saved: ReturnType<typeof announced> = [];
  beforeEach(() => {
    saved = announced();
    for (const access of saved) withdraw(access.id);
  });
  afterEach(() => {
    for (const access of announced()) withdraw(access.id);
    for (const access of saved) announce(access);
  });
}
