import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";
import postgres from "postgres";

import { Actor, Config, deserializeJsonText, NIL_UUID, type OmzEnv, onError } from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import type { Setup } from "./machine.ts";
import type { StepId } from "./state.ts";
import { CODE, database, type Fixture, fixture } from "./testing.ts";

// After testing.ts, which stands in for modules other threads port (see there).
const { DatabaseInput, DomainInput, RetryInput, router, SsoInput, validDomain } = await import("./api.ts");
const { openapi } = await import("./openapi.ts");
const { SetupError } = await import("./error.ts");

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const READY_FOR_DOMAIN: StepId[] = [
  "images",
  "database",
  "keycloak",
  "vaultwarden",
  "zulip",
  "identity",
  "passwords",
  "chat",
];

function user(): Actor {
  return Actor.user({ id: NIL_UUID, email: "a@example.com", roles: ["admin"] });
}

/// The router with `actor` in the request, as the Rust test inserts it into the request extensions.
function app(setup: Setup, actor: Actor): Hono<OmzEnv> {
  const routes = new Hono<OmzEnv>();
  routes.onError(onError);
  routes.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  routes.route("/", router(setup));
  return routes;
}

async function call(
  setup: Setup,
  method: string,
  path: string,
  actor: Actor,
  body: unknown,
  signal?: AbortSignal,
): Promise<[number, Json]> {
  const init: RequestInit = { method, headers: { "content-type": "application/json" } };
  if (signal !== undefined) {
    init.signal = signal;
  }
  if (method !== "GET") {
    init.body = JSON.stringify(body);
  }
  const response = await app(setup, actor).request(path, init);
  const text = await response.text();
  let value: Json = null;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  return [response.status, value];
}

function post(setup: Setup, path: string, body: unknown, signal?: AbortSignal): Promise<[number, Json]> {
  return call(setup, "POST", path, Actor.setup(), body, signal);
}

/// This machine's first IPv4 address other than the loopback, which the database step takes for a host.
function ownAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const one of list ?? []) {
      if (one.family === "IPv4" && !one.internal) return one.address;
    }
  }
  process.stderr.write("skipped: this machine has no IPv4 address besides the loopback\n");
  return undefined;
}

/// A TCP relay on this machine's own address to a database on the loopback.
/// docs/k3s.md puts one in front of a PostgreSQL that listens on the loopback only.
/// It takes connections from this machine only.
class Relay {
  private constructor(
    private readonly server: Server,
    private readonly sockets: Set<Socket>,
    readonly address: string,
    readonly port: number,
  ) {}

  /// A relay to the host and port of the connection string `target`, or `undefined` without an own address.
  static async start(target: string): Promise<Relay | undefined> {
    const address = ownAddress();
    if (address === undefined) return undefined;
    const to = new URL(target);
    const host = to.hostname.replace(/^\[(.*)\]$/, "$1");
    const port = to.port === "" ? 5432 : Number(to.port);
    const sockets = new Set<Socket>();
    const server = createServer((client) => {
      if (client.remoteAddress?.replace(/^::ffff:/, "") !== address) {
        client.destroy();
        return;
      }
      const upstream = connect(port, host);
      for (const socket of [client, upstream]) {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => {
          sockets.delete(socket);
          client.destroy();
          upstream.destroy();
        });
      }
      client.pipe(upstream);
      upstream.pipe(client);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, address, resolve);
    });
    return new Relay(server, sockets, address, (server.address() as { port: number }).port);
  }

  /// `url` with the relay's address and port.
  url(url: string): string {
    const relayed = new URL(url);
    relayed.hostname = this.address;
    relayed.port = String(this.port);
    return relayed.toString();
  }

  /// Drops every relayed connection, as a network that fails.
  cut(): void {
    for (const socket of this.sockets) socket.destroy();
  }

  async close(): Promise<void> {
    this.cut();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

/// Waits up to `ms` for `ready`, failing the test when it never holds.
async function until(ready: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

function code(body: Json): string {
  const value = body?.error?.code;
  return typeof value === "string" ? value : "";
}

/// `valid_domain(text).ok()`.
function check(text: string): string | undefined {
  try {
    return validDomain(text);
  } catch {
    return undefined;
  }
}

function statusOf(setup: Setup, id: StepId): string | undefined {
  return setup.state().steps.find((step) => step.id === id)?.status;
}

function detailOf(setup: Setup, id: StepId): string | undefined {
  return setup.state().steps.find((step) => step.id === id)?.detail;
}

describe("setup api", () => {
  test("only the token holder sees the pairing code", async () => {
    const fx = fixture([]);
    try {
      const [status, anonymous] = await call(fx.setup, "GET", "/api/setup/state", Actor.anonymous(), null);
      expect(status).toBe(200);
      expect("pairing_code" in anonymous).toBe(false);
      expect(anonymous.needs).toBe("database");
      const [, holder] = await call(fx.setup, "GET", "/api/setup/state", Actor.setup(), null);
      expect(holder.pairing_code).toBe(CODE);
    } finally {
      await fx.cleanup();
    }
  });

  test("inputs need the token and setup mode", async () => {
    const fx = fixture([]);
    try {
      const body = { url: "postgres://u:p@h/db" };
      let [status] = await call(fx.setup, "POST", "/api/setup/database", Actor.anonymous(), body);
      expect(status).toBe(401);
      [status] = await call(fx.setup, "POST", "/api/setup/database", user(), body);
      expect(status).toBe(403);
      fx.setup.app().setMode("ready");
      const [conflict, answer] = await post(fx.setup, "/api/setup/database", body);
      expect([conflict, code(answer)]).toEqual([409, "setup_complete"]);
    } finally {
      await fx.cleanup();
    }
  });

  test("inputs out of turn are refused", async () => {
    const fx = fixture([]);
    const done = fixture(READY_FOR_DOMAIN);
    try {
      const cases: [string, unknown][] = [
        ["/api/setup/domain", { domain: null }],
        ["/api/setup/sso", { google: null }],
        ["/api/setup/admin", { name: "A", email: "a@example.com", password: "12345678" }],
      ];
      for (const [path, body] of cases) {
        const [status, answer] = await post(fx.setup, path, body);
        expect([path, status, code(answer)]).toEqual([path, 409, "setup_step_not_expected"]);
      }
      const [status, answer] = await post(done.setup, "/api/setup/database", { url: "postgres://u:p@h/db" });
      expect([status, code(answer)]).toEqual([409, "setup_step_not_expected"]);
    } finally {
      await fx.cleanup();
      await done.cleanup();
    }
  });

  test("a bad database is reported and asked again", async () => {
    const fx = fixture([]);
    try {
      let [status, answer] = await post(fx.setup, "/api/setup/database", { url: "nope" });
      expect([status, code(answer)]).toEqual([400, "invalid_database_url"]);
      expect(Object.keys(answer.error.fields ?? {})).toEqual(["url"]);
      expect(typeof answer.error.fields.url).toBe("string");
      expect(statusOf(fx.setup, "database")).toBe("pending");

      const address = ownAddress();
      if (address === undefined) return;
      const unreachable = { url: `postgres://u:p@${address}:1/omz` };
      [status, answer] = await post(fx.setup, "/api/setup/database", unreachable);
      expect([status, code(answer)]).toEqual([400, "database_unreachable"]);
      const state = fx.setup.state();
      expect(state.steps.find((step) => step.id === "database")?.status).toBe("failed");
      expect(state.needs).toBe("database");
      const saved = readFileSync(join(fx.dir.path(), "setup.json"), "utf8");
      expect(saved).toContain('"failed"');
    } finally {
      await fx.cleanup();
    }
  });

  test("turn order is checked before the input", async () => {
    const done = fixture(READY_FOR_DOMAIN);
    const early = fixture([]);
    try {
      let [status, answer] = await post(done.setup, "/api/setup/database", { url: "nope" });
      expect([status, code(answer)]).toEqual([409, "setup_step_not_expected"]);
      [status, answer] = await post(early.setup, "/api/setup/domain", { domain: "-" });
      expect([status, code(answer)]).toEqual([409, "setup_step_not_expected"]);
    } finally {
      await done.cleanup();
      await early.cleanup();
    }
  });

  // After a closed tab or Ctrl-C, the step runs to its end and settles.
  test("an input step runs once at a time and settles after its client goes away", async () => {
    const address = ownAddress();
    if (address === undefined) return;
    // A server that takes the connection and never answers the startup, so the step waits on it.
    const accepted: Socket[] = [];
    const silent = createServer((socket) => {
      accepted.push(socket);
      socket.resume();
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => silent.listen(0, address, resolve));
    const url = `postgres://u:p@${address}:${(silent.address() as { port: number }).port}/omz`;
    const stop = () => {
      silent.close();
      for (const socket of accepted) socket.destroy();
    };
    const fx = fixture([]);
    const client = new AbortController();
    const first = post(fx.setup, "/api/setup/database", { url }, client.signal);
    try {
      await until(() => accepted.length > 0, 5000, "the connection");
      expect(statusOf(fx.setup, "database")).toBe("running");
      const [status, answer] = await post(fx.setup, "/api/setup/database", { url: "postgres://u:p@h/db" });
      expect([status, code(answer)]).toEqual([409, "setup_step_not_expected"]);

      const aborted = Date.now();
      client.abort();
      const [gone] = await first;
      expect(gone).toBe(499);
      expect(Date.now() - aborted).toBeLessThan(1000);
      // The step goes on without its client.
      expect(statusOf(fx.setup, "database")).toBe("running");

      // The database goes away too: the step fails and the database is asked for again.
      stop();
      await until(() => statusOf(fx.setup, "database") !== "running", 15_000, "the step to settle");
      expect(statusOf(fx.setup, "database")).toBe("failed");
      expect(fx.setup.state().needs).toBe("database");
      expect(fx.setup.app().dbIfAttached()).toBeUndefined();
      expect(readFileSync(join(fx.dir.path(), "setup.json"), "utf8")).toContain('"failed"');
      // The next request runs the step again.
      const [again, refused] = await post(fx.setup, "/api/setup/database", { url });
      expect([again, code(refused)]).toEqual([400, "database_unreachable"]);
    } finally {
      client.abort();
      await first.catch(() => undefined);
      stop();
      await fx.cleanup();
    }
  }, 30_000);

  test("a database request whose client goes away still connects the database", async () => {
    // An empty database, so the step creates the schemas.
    const db = await TempDb.create();
    if (db === null) return;
    const relay = await Relay.start(db.url);
    const fx = fixture(["images"]);
    const client = new AbortController();
    const holder = postgres(db.url, { max: 1, onnotice: () => {} });
    const held = Promise.withResolvers<void>();
    let holding: Promise<unknown> | undefined;
    try {
      if (relay === undefined) return;
      // An open transaction that creates the omz schema holds the step at its CREATE SCHEMA.
      const begun = Promise.withResolvers<void>();
      holding = holder
        .begin(async (tx) => {
          await tx.unsafe("CREATE SCHEMA omz");
          begun.resolve();
          await held.promise;
          throw new Error("rollback");
        })
        .catch(() => undefined);
      await begun.promise;
      const url = relay.url(db.url);
      const first = post(fx.setup, "/api/setup/database", { url }, client.signal);
      await until(() => statusOf(fx.setup, "database") === "running", 5000, "the step to start");
      client.abort();
      const [gone] = await first;
      expect(gone).toBe(499);
      expect(statusOf(fx.setup, "database")).toBe("running");

      // `settle` wakes the driver once it saved the step.
      const settled = fx.setup.woken();
      held.resolve();
      await settled;
      expect(statusOf(fx.setup, "database")).toBe("done");
      expect(fx.setup.app().dbIfAttached()).toBeDefined();
      expect(Config.load(join(fx.dir.path(), "server.toml")).databaseUrl?.expose()).toBe(url);
    } finally {
      client.abort();
      held.resolve();
      await holding;
      await holder.end({ timeout: 5 });
      await fx.cleanup();
      await relay?.close();
      await db.drop();
    }
  }, 30_000);

  // The services run in K3s pods, where this machine's loopback is the pod's own.
  test("a database on this machine's loopback is refused before the step starts", async () => {
    const fx = fixture(["images"]);
    try {
      for (const url of ["postgres://u:p@localhost/db", "postgres://u:p@127.0.0.1:5432/db", "postgres://u:p@[::1]/db"]) {
        const [status, answer] = await post(fx.setup, "/api/setup/database", { url });
        expect([url, status, code(answer), Object.keys(answer.error.fields ?? {})]).toEqual([
          url,
          400,
          "database_on_loopback",
          ["url"],
        ]);
        expect(typeof answer.error.fields.url).toBe("string");
        expect(statusOf(fx.setup, "database")).toBe("pending");
        expect(fx.setup.state().needs).toBe("database");
      }
    } finally {
      await fx.cleanup();
    }
  });

  test("a good database is attached and saved", async () => {
    const db = await database();
    if (db === undefined) {
      return;
    }
    const relay = await Relay.start(db.url);
    const fx = fixture(["images"]);
    try {
      if (relay === undefined) return;
      const url = relay.url(db.url);
      const [status, state] = await post(fx.setup, "/api/setup/database", { url });
      expect([status, status === 200 ? "" : JSON.stringify(state)]).toEqual([200, ""]);
      expect(state.steps[1].status).toBe("done");
      expect(state.steps[1].detail.startsWith("PostgreSQL ")).toBe(true);
      expect(fx.setup.app().dbIfAttached()).toBeDefined();
      expect(fx.setup.serviceEnv().dsn.url).toBe(url);
      const saved = Config.load(join(fx.dir.path(), "server.toml"));
      expect(saved.databaseUrl?.expose()).toBe(url);
    } finally {
      await fx.cleanup();
      await relay?.close();
      await db.drop();
    }
  });

  // A reinstall that gives setup the database of a finished server must not take that server over.
  test("a database that already finished setup is refused", async () => {
    const db = await database();
    if (db === undefined) return;
    const relay = await Relay.start(db.url);
    const fixtures: Fixture[] = [];
    const fresh = (): Setup => {
      const fx = fixture(["images"]);
      fixtures.push(fx);
      return fx.setup;
    };
    try {
      if (relay === undefined) return;
      const url = relay.url(db.url);
      const first = fresh();
      let [status] = await post(first, "/api/setup/database", { url });
      expect(status).toBe(200);
      // A setup that never finished leaves the database open to the next attempt.
      const again = fresh();
      [status] = await post(again, "/api/setup/database", { url });
      expect(status).toBe(200);
      await again.complete();

      const next = fresh();
      const [refused, answer] = await post(next, "/api/setup/database", { url });
      expect([refused, code(answer), Object.keys(answer.error.fields ?? {})]).toEqual([400, "database_in_use", ["url"]]);
      expect(typeof answer.error.fields.url).toBe("string");
      expect(next.app().mode()).toBe("setup");
      expect(next.app().dbIfAttached()).toBeUndefined();
      expect(statusOf(next, "database")).toBe("failed");
      expect(next.state().needs).toBe("database");
    } finally {
      for (const fx of fixtures) await fx.cleanup();
      await relay?.close();
      await db.drop();
    }
  }, 60_000);

  test("the domain is checked skipped or chosen", async () => {
    const fx = fixture(READY_FOR_DOMAIN);
    const chosen = fixture(READY_FOR_DOMAIN);
    try {
      const [bad, answer] = await post(fx.setup, "/api/setup/domain", { domain: "not a domain" });
      expect([bad, code(answer)]).toEqual([400, "invalid_domain"]);
      const [status, state] = await post(fx.setup, "/api/setup/domain", { domain: null });
      expect(status).toBe(200);
      expect(state.needs).toBe("sso");
      expect(state.pairing_code).toBe(CODE);
      expect(detailOf(fx.setup, "domain")).toBe("skipped");
      expect(fx.setup.chosenDomain()).toBeUndefined();

      const [ok] = await post(chosen.setup, "/api/setup/domain", { domain: "Work.Example.com." });
      expect(ok).toBe(200);
      expect(chosen.setup.chosenDomain()).toBe("work.example.com");
      expect(statusOf(chosen.setup, "domain")).toBe("pending");
    } finally {
      await fx.cleanup();
      await chosen.cleanup();
    }
  });

  test("google needs a domain and can be skipped", async () => {
    const fx = fixture([...READY_FOR_DOMAIN, "domain"]);
    try {
      const google = { google: { client_id: "id", client_secret: "secret" } };
      const [refused, answer] = await post(fx.setup, "/api/setup/sso", google);
      expect([refused, code(answer)]).toEqual([400, "domain_required"]);
      const [status, state] = await post(fx.setup, "/api/setup/sso", { google: null });
      expect(status).toBe(200);
      expect(state.needs).toBe("admin");
      expect(detailOf(fx.setup, "sso")).toBe("skipped");
    } finally {
      await fx.cleanup();
    }
  });

  test("the admin is checked before it is created", async () => {
    const fx = fixture([...READY_FOR_DOMAIN, "domain", "sso"]);
    try {
      const cases: [unknown, string][] = [
        [{ name: " ", email: "a@example.com", password: "12345678" }, "invalid_name"],
        [{ name: "A", email: "a.example.com", password: "12345678" }, "invalid_email"],
        [{ name: "A", email: "@example.com", password: "12345678" }, "invalid_email"],
        [{ name: "A", email: "a@localhost", password: "12345678" }, "invalid_email"],
        [{ name: "A", email: "a@example.com", password: "1234567" }, "weak_password"],
      ];
      for (const [body, expected] of cases) {
        const [status, answer] = await post(fx.setup, "/api/setup/admin", body);
        expect([status, code(answer)]).toEqual([400, expected]);
        const field = expected === "invalid_name" ? "name" : expected === "invalid_email" ? "email" : "password";
        expect([expected, Object.keys(answer.error.fields ?? {})]).toEqual([expected, [field]]);
        expect([expected, typeof answer.error.fields?.[field]]).toEqual([expected, "string"]);
      }
      expect(statusOf(fx.setup, "admin")).toBe("pending");
      const valid = { name: "A", email: "a@example.com", password: "12345678" };
      const [status, answer] = await post(fx.setup, "/api/setup/admin", valid);
      expect([status, code(answer)]).toEqual([503, "not_ready"]);
      expect(statusOf(fx.setup, "admin")).toBe("failed");
      expect(fx.setup.state().needs).toBe("admin");
    } finally {
      await fx.cleanup();
    }
  });

  test("only failed steps are retried", async () => {
    const fx = fixture([]);
    try {
      let [status, answer] = await post(fx.setup, "/api/setup/retry", { step: "images" });
      expect([status, code(answer)]).toEqual([409, "step_not_failed"]);
      [status] = await call(fx.setup, "POST", "/api/setup/retry", Actor.anonymous(), { step: "images" });
      expect(status).toBe(401);
      await fx.setup.settle("images", new SetupError({ kind: "NotRoot" }));
      expect(statusOf(fx.setup, "images")).toBe("failed");
      [status, answer] = await post(fx.setup, "/api/setup/retry", { step: "images" });
      expect(status).toBe(200);
      expect(answer.steps[0].status).toBe("pending");
    } finally {
      await fx.cleanup();
    }
  });

  test("events send the state then every change", async () => {
    const fx = fixture([]);
    const decoder = new TextDecoder();
    try {
      const response = await app(fx.setup, Actor.setup()).request("/api/setup/events");
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      const body = response.body?.getReader();
      if (body === undefined) throw new Error("no body");
      const first = decoder.decode((await body.read()).value);
      expect(first.startsWith("data: {")).toBe(true);
      expect(first).toContain(CODE);
      fx.setup.progress("images", 42, "redis 1 of 2 MB");
      const second = decoder.decode((await body.read()).value);
      expect(second).toContain('"progress":42');
      expect(second).toContain("redis 1 of 2 MB");
      await body.cancel();

      const anonymous = await app(fx.setup, Actor.anonymous()).request("/api/setup/events");
      const other = anonymous.body?.getReader();
      if (other === undefined) throw new Error("no body");
      const opening = decoder.decode((await other.read()).value);
      expect(opening).not.toContain("pairing_code");
      await other.cancel();
    } finally {
      await fx.cleanup();
    }
  });

  test("domains are dns names", () => {
    const good: [string, string][] = [
      ["work.example.com", "work.example.com"],
      [" Work.Example.COM. ", "work.example.com"],
      ["xn--bcher-kva.example", "xn--bcher-kva.example"],
      ["a-b.example.io", "a-b.example.io"],
    ];
    for (const [text, expected] of good) {
      expect([text, check(text)]).toEqual([text, expected]);
    }
    const longLabel = `${"a".repeat(64)}.example.com`;
    const longName = `${Array(25).fill("abcdefghij").join(".")}.com`;
    for (const text of [
      "localhost",
      "203.0.113.7",
      "-a.example.com",
      "a-.example.com",
      "a..example.com",
      "a_b.example.com",
      "work example.com",
      longLabel,
      longName,
    ]) {
      expect([text, check(text)]).toEqual([text, undefined]);
    }
    expect(check(`${"a".repeat(63)}.example.com`)).toBeDefined();
  });

  // Axum's `Json<T>` rejections show which bodies each input struct refuses and with what status and code.
  // Rejection text follows the library.
  test("request bodies are read as serde reads them", async () => {
    const fx = fixture([]);
    const domain = fixture(READY_FOR_DOMAIN);
    const sso = fixture([...READY_FOR_DOMAIN, "domain"]);
    const admin = fixture([...READY_FOR_DOMAIN, "domain", "sso"]);
    try {
      const cases: [Setup, string, string, number, string][] = [
        // DatabaseInput: missing, unknown, wrong type, null for a required String.
        [fx.setup, "/api/setup/database", "{}", 422, "invalid_body"],
        [fx.setup, "/api/setup/database", '{"url":"x","a":1}', 422, "invalid_body"],
        [fx.setup, "/api/setup/database", '{"url":5}', 422, "invalid_body"],
        [fx.setup, "/api/setup/database", '{"url":null}', 422, "invalid_body"],
        // DomainInput: `Option<bool>` takes a boolean or null only; unknown fields are refused.
        [domain.setup, "/api/setup/domain", '{"domain":"a.example","meetings":"yes"}', 422, "invalid_body"],
        [domain.setup, "/api/setup/domain", '{"domain":null,"x":1}', 422, "invalid_body"],
        // GoogleInput inside SsoInput: a missing or unknown key of the nested object.
        [sso.setup, "/api/setup/sso", '{"google":{"client_id":"a"}}', 422, "invalid_body"],
        [sso.setup, "/api/setup/sso", '{"google":{"client_id":"a","client_secret":"b","x":1}}', 422, "invalid_body"],
        // AdminInput: every field required.
        [admin.setup, "/api/setup/admin", '{"name":"A","email":"a@example.com"}', 422, "invalid_body"],
        // RetryInput: a StepId is a string naming a variant; a number is a syntax error to serde_json (400).
        [fx.setup, "/api/setup/retry", '{"step":"nope"}', 422, "invalid_body"],
        [fx.setup, "/api/setup/retry", '{"step":1}', 400, "bad_request"],
      ];
      // Every case is compared at once, so a failure shows all of them.
      const answers: unknown[] = [];
      for (const [setup, path, body] of cases) {
        const [got, answer] = await raw(setup, path, Actor.setup(), body);
        answers.push([path, body, got, code(answer)]);
      }
      expect(answers).toEqual(cases.map(([, path, body, status, errorCode]) => [path, body, status, errorCode]));
      // `Option` fields take a missing key or null as `None`.
      const [skipped, state] = await raw(domain.setup, "/api/setup/domain", Actor.setup(), "{}");
      expect([skipped, state.needs]).toEqual([200, "sso"]);
      const [none, next] = await raw(sso.setup, "/api/setup/sso", Actor.setup(), '{"google":null}');
      expect([none, next.needs]).toEqual([200, "admin"]);
    } finally {
      await fx.cleanup();
      await domain.cleanup();
      await sso.cleanup();
      await admin.cleanup();
    }
  });

  // Axum runs extractors in this order: State, Actor, then Json. The `Actor` extractor never rejects.
  // A bad body therefore gets a response before the caller, mode, or turn checks.
  test("a bad body is refused before the caller, the mode and the turn are checked", async () => {
    const fx = fixture([]);
    const ready = fixture([]);
    ready.setup.app().setMode("ready");
    try {
      // The last element is our own message where there is one; `undefined` where the text follows the library.
      const cases: [string, Setup, string, Actor, string, string, number, string, string | undefined][] = [
        // Anonymous (401) and signed-in users (403) with a body serde refuses: 422.
        ["anonymous", fx.setup, "/api/setup/database", Actor.anonymous(), "{}", "application/json", 422, "invalid_body", undefined],
        ["user", fx.setup, "/api/setup/database", user(), "{}", "application/json", 422, "invalid_body", undefined],
        // Setup already complete (409): still the body first.
        ["complete", ready.setup, "/api/setup/database", Actor.anonymous(), "{}", "application/json", 422, "invalid_body", undefined],
        // Not the step's turn (409): the body first.
        ["out of turn", fx.setup, "/api/setup/domain", Actor.setup(), '{"domain":null,"x":1}', "application/json", 422, "invalid_body", undefined],
        // Not JSON at all: 415 before 401, and 400 for text that is not JSON.
        [
          "not json",
          fx.setup,
          "/api/setup/retry",
          Actor.anonymous(),
          '{"step":"images"}',
          "text/plain",
          415,
          "unsupported_media_type",
          undefined,
        ],
        [
          "eof",
          fx.setup,
          "/api/setup/retry",
          Actor.anonymous(),
          "{",
          "application/json",
          400,
          "bad_request",
          undefined,
        ],
        // With a body that parses, the handler's own order: setup complete (409) before the caller (401).
        [
          "complete then caller",
          ready.setup,
          "/api/setup/retry",
          Actor.anonymous(),
          '{"step":"images"}',
          "application/json",
          409,
          "setup_complete",
          "setup is already complete",
        ],
        ["caller", fx.setup, "/api/setup/retry", Actor.anonymous(), '{"step":"images"}', "application/json", 401, "unauthorized", "sign-in required"],
      ];
      // Every case is compared at once, so a failure shows all of them.
      const answers: unknown[] = [];
      for (const [name, setup, path, actor, body, type, , , message] of cases) {
        const [status, answer] = await raw(setup, path, actor, body, type);
        answers.push([name, status, code(answer), message === undefined ? undefined : answer?.error?.message]);
      }
      expect(answers).toEqual(cases.map(([name, , , , , , status, errorCode, message]) => [name, status, errorCode, message]));
    } finally {
      await fx.cleanup();
      await ready.cleanup();
    }
  });

  // `pairing_code` has `skip_serializing_if = "Option::is_none"`, so it is absent rather than `null`.
  // `needs` is a plain `Option`; it is `null` when absent.
  test("answers leave out a missing pairing code and write needs as null", async () => {
    const fx = fixture(["images", "database"]);
    try {
      // Services still start, so nothing is asked.
      expect(fx.setup.state().needs).toBeNull();
      const response = await app(fx.setup, Actor.anonymous()).request("/api/setup/state");
      const text = await response.text();
      expect(text).not.toContain("pairing_code");
      expect(text).toContain('"needs":null,"done":false}');
      const holder = await (await app(fx.setup, Actor.setup()).request("/api/setup/state")).text();
      expect(holder.endsWith(`"needs":null,"done":false,"pairing_code":"${CODE}"}`)).toBe(true);
    } finally {
      await fx.cleanup();
    }
  });

  // OpenAPI registers these bodies with the same serde behavior. Missing and `null` Option fields are `None`.
  // Unknown keys, wrong types, and missing required fields are refused.
  test("the documented bodies read as serde reads them", () => {
    expect(Object.keys(openapi().paths)).toContain("/api/setup/domain");
    const read = deserializeJsonText;
    expect(read("{}", DomainInput)).toEqual({});
    const cleared = read('{"domain":null,"meetings":null}', DomainInput);
    expect([cleared.domain ?? undefined, cleared.meetings ?? undefined]).toEqual([undefined, undefined]);
    expect(read('{"domain":"a.example.com","meetings":false}', DomainInput)).toEqual({
      domain: "a.example.com",
      meetings: false,
    });
    expect(() => read('{"x":1}', DomainInput)).toThrow();
    expect(() => read('{"meetings":"no"}', DomainInput)).toThrow();
    expect(() => read("{}", DatabaseInput)).toThrow();
    expect(read("{}", SsoInput)).toEqual({});
    expect(read('{"google":null}', SsoInput).google ?? undefined).toBeUndefined();
    expect(() => read('{"google":{"client_id":"a"}}', SsoInput)).toThrow();
    expect(() => read('{"step":"nope"}', RetryInput)).toThrow();
  });
});

/// A POST of `body` as given (bytes, not re-encoded) with `content-type`.
async function raw(
  setup: Setup,
  path: string,
  actor: Actor,
  body: string,
  contentType = "application/json",
): Promise<[number, Json]> {
  const response = await app(setup, actor).request(path, {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  });
  const text = await response.text();
  let value: Json = null;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  return [response.status, value];
}
