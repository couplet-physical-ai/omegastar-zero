// Tests use these stand-ins only when another module is missing from this checkout.
// A real module takes precedence when available.
// Import this file before loading Sign files with `await import(...)`, because static imports run before `mock.module`.
//
// The shapes follow the real modules' exports, with the names the sign files import:
// - `../services/index.ts`: `engines` (Engine, register, find, notePass, problem, serve, engineTlsCa,
//   EngineDatabase, engineDatabase, provisionDatabase, serverConnection, databaseTls), `secret`,
//   `ensureSecret`, `putSecret`, `podUrl`. Secrets live in memory.
// - `../setup/index.ts`: `hostnames.register` / `hostnames.unregister`, `Setup`.
// - `../identity/index.ts`: `PUBLIC_URL_SETTING`.
// - `../notify/index.ts`: `Notification.new`, `send`.
// - `../../lib/runtime/index.ts`: `Container`, `Probe`, `Policy`, `Health`, `images`, `Runtime`, `K3s`,
//   `ServiceSpec`. Its K3s rendering is not reproduced: the manifest test runs only against the real one.

import { mock } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { type AppState, type Config, SocketAddr } from "../../core/index.ts";

const here = import.meta.dir;

function missing(relative: string): boolean {
  return !existsSync(join(here, relative));
}

/** Which stand-ins are in use, by import path. */
export const MOCKED = new Set<string>();

function standIn(path: string, factory: () => Record<string, unknown>): void {
  if (!missing(path)) return;
  MOCKED.add(path);
  mock.module(path, factory);
}

/** Whether tests use real `lib/runtime`, including its K3s manifest rendering. */
export function realRuntime(): boolean {
  return !MOCKED.has("../../lib/runtime/index.ts");
}

// ../services/index.ts

const SECRETS = new Map<string, string>();

function secretKey(module: string, name: string): string {
  return `${module}\u0000${name}`;
}

type EngineTls =
  | { readonly kind: "off" }
  | { readonly kind: "no_verify" }
  | { readonly kind: "verify"; readonly ca: string | null; readonly host: boolean };

interface Engine {
  id(): string;
  stop(state: AppState): Promise<void>;
  start(state: AppState): Promise<void>;
  logs(state: AppState, lines: number): Promise<string>;
  ownBackup?(): unknown;
}

class EngineDatabase {
  readonly name: string;
  readonly role: string;
  readonly password: string;

  constructor(fields: { name: string; role: string; password: string }) {
    this.name = fields.name;
    this.role = fields.role;
    this.password = fields.password;
  }

  url(server: URL): URL | null {
    const url = new URL(server.href);
    url.pathname = this.name;
    url.username = this.role;
    url.password = this.password;
    return url;
  }
}

standIn("../services/index.ts", () => {
  const registered: Engine[] = [];
  const problems = new Map<string, { code: string; message: string; hint: string }>();
  const engines = {
    EngineDatabase,
    register(engine: Engine): void {
      const at = registered.findIndex((known) => known.id() === engine.id());
      if (at >= 0) registered.splice(at, 1);
      registered.push(engine);
    },
    find(id: string): Engine | null {
      return registered.find((engine) => engine.id() === id) ?? null;
    },
    notePass(id: string, error?: unknown): void {
      problems.delete(id);
      if (error !== null && error !== undefined) {
        problems.set(id, { code: "internal_error", message: String(error), hint: "" });
      }
    },
    problem(id: string) {
      return problems.get(id) ?? null;
    },
    engineTlsCa(tls: EngineTls): string | null {
      return tls.kind === "verify" ? tls.ca : null;
    },
    serve(): Promise<SocketAddr> {
      return Promise.reject(new Error("no runtime in tests"));
    },
    engineDatabase(): Promise<EngineDatabase | null> {
      return Promise.resolve(null);
    },
    provisionDatabase(): Promise<EngineDatabase> {
      return Promise.reject(new Error("no engine databases in tests"));
    },
    serverConnection(): URL {
      return new URL("postgres://omz@localhost:5432/omz?sslmode=disable");
    },
    databaseTls(): Promise<EngineTls> {
      return Promise.resolve({ kind: "off" });
    },
  };
  return {
    engines,
    secret(_state: AppState, module: string, name: string): Promise<string | null> {
      return Promise.resolve(SECRETS.get(secretKey(module, name)) ?? null);
    },
    putSecret(_state: AppState, module: string, name: string, value: string): Promise<void> {
      SECRETS.set(secretKey(module, name), value);
      return Promise.resolve();
    },
    ensureSecret(_state: AppState, module: string, name: string): Promise<string> {
      const key = secretKey(module, name);
      const found = SECRETS.get(key);
      if (found !== undefined) return Promise.resolve(found);
      const value = randomBytes(32).toString("hex");
      SECRETS.set(key, value);
      return Promise.resolve(value);
    },
    podUrl(config: Config): string | null {
      const daemon = config.runtime.daemonAddress;
      if (daemon === undefined) return null;
      return `http://${SocketAddr.of(daemon, config.services.internalPort).toString()}`;
    },
  };
});

// ../setup/index.ts

function NoSetup(): never {
  throw new Error("no setup in tests");
}

standIn("../setup/index.ts", () => ({
  hostnames: {
    register(): Promise<never> {
      return Promise.reject(new Error("no host registry in tests"));
    },
    unregister(): Promise<boolean> {
      return Promise.resolve(false);
    },
  },
  Setup: NoSetup,
  // proxmox's stand-in for the same module: bun keeps one mock per path in a test process, with the export
  // names of the first factory, so both stand-ins export the union.
  running: () => undefined,
}));

// ../identity/index.ts

standIn("../identity/index.ts", () => ({
  PUBLIC_URL_SETTING: "access.public_url",
  // proxmox's stand-in (see `running` above).
  Keycloak: { new: () => Promise.reject(new Error("no Keycloak in tests")) },
}));

// ../notify/index.ts

standIn("../notify/index.ts", () => ({
  // proxmox's stand-in (see `running` above).
  Kind: { Module: "module" },
  Notification: {
    new(kind: string, title: string, body: string, url: string) {
      return { kind, title, subtitle: null, body, url, actor: null, thread: null, category: null, chat: null, data: null };
    },
  },
  send(): Promise<undefined> {
    return Promise.resolve(undefined);
  },
}));

// ../../lib/runtime/index.ts

function unavailable(): Promise<never> {
  return Promise.reject(new Error("no runtime in tests"));
}

standIn("../../lib/runtime/index.ts", () => {
  class Container {
    name: string;
    image: string;
    args: string[] = [];
    env: [string, string][] = [];
    secretEnv: [string, unknown][] = [];
    mounts: unknown[] = [];
    readiness: unknown = undefined;
    memoryMib: number | undefined = undefined;
    hostPorts: unknown[] = [];

    constructor(name: string, image: string) {
      this.name = name;
      this.image = image;
    }
  }
  class K3s {
    manifests(): never {
      throw new Error("lib/runtime is not in this checkout: its K3s rendering is not reproduced here");
    }
  }
  return {
    Container,
    K3s,
    Probe: {
      Http: (fields: { port: number; path: string }) => ({ kind: "Http", ...fields }),
      Tcp: (fields: { port: number }) => ({ kind: "Tcp", ...fields }),
    },
    Policy: { IfStopped: "IfStopped", IfChanged: "IfChanged", Always: "Always" },
    Health: { Missing: "Missing", Stopped: "Stopped", Starting: "Starting", Ready: "Ready" },
    images: { DOCUMENSO: "docker.io/documenso/documenso:v2.23.1" },
    Runtime: {
      fromConfig: () => ({ stop: unavailable, remove: unavailable, health: unavailable, logs: unavailable }),
    },
    ServiceSpec: {
      fingerprint: (): never => {
        throw new Error("lib/runtime is not in this checkout");
      },
    },
  };
});

// A signed-in person with a running engine, for tests that go through Sign's routes to a fake engine.

/** A test database, the person `PERSON` with a Sign account and token, and Sign running at `upstream`. */
export interface PersonApp {
  state: AppState;
  app: import("hono").Hono<import("../../core/index.ts").OmzEnv>;
  /** Drops the database. */
  close(): Promise<void>;
}

export const PERSON = "0190b7a2-6c4e-7a00-8000-0000000000a1";

/**
 * Builds Sign's routes for `PERSON`, a `sign:read`/`sign:write` user, against `upstream`, such as `127.0.0.1:port`.
 * Returns `null` when `OMZ_TEST_DATABASE_URL` is unset.
 * Uses real services and people modules when available. Otherwise it uses the stand-ins and a minimal `omz.people`.
 */
export async function personApp(upstream: string): Promise<PersonApp | null> {
  const { Actor, settings } = await import("../../core/index.ts");
  const { fixedAuthenticator, moduleApp, TempDb, testState } = await import("../../core/testing.ts");
  const temp = await TempDb.create();
  if (temp === null) return null;
  const { spec } = await import("./index.ts");
  const { secretName } = await import("./people.ts");
  const { stateDefault } = await import("./engine.ts");
  const specs: import("../../core/index.ts").ModuleSpec[] = [];
  if (!MOCKED.has("../services/index.ts")) specs.push((await import("../services/index.ts")).spec());
  const peopleReal = !missing("../people/index.ts");
  if (peopleReal) specs.push((await import("../people/index.ts")).spec());
  specs.push(spec());
  const actor = Actor.user({ id: PERSON, email: "ada@example.com", roles: ["sign:read", "sign:write"] });
  const state = testState(specs, { authenticator: fixedAuthenticator(actor) });
  await state.attachDb(await temp.connect());
  const sql = state.db().sql;
  if (!peopleReal) {
    await sql.unsafe(
      "CREATE TABLE omz.people (id uuid PRIMARY KEY, email text NOT NULL, name text NOT NULL, active boolean NOT NULL DEFAULT true)",
    );
  }
  await sql.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [PERSON, "ada@example.com", "Ada"]);
  await sql.unsafe(
    "INSERT INTO omz.sign_people (person_id, engine_user, engine_team, email, active) VALUES ($1, 1, 1, $2, true)",
    [PERSON, "ada@example.com"],
  );
  const { putSecret } = (await import("../services/index.ts")) as {
    putSecret: (app: AppState, module: string, name: string, value: string) => Promise<void>;
  };
  await putSecret(state, "sign", secretName(PERSON), "api_tok");
  await settings.set(sql, "sign.engine", {
    ...stateDefault(),
    phase: "installed",
    enabled: true,
    upstream,
    public_url: "https://sign.example.com",
  });
  return {
    state,
    app: moduleApp(state, [spec()]),
    close: async () => {
      await state.db().close();
      await temp.drop();
    },
  };
}
