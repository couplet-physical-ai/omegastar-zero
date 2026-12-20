import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

import { Hono } from "hono";

import { Actor, Config, deserializeJsonText, NIL_UUID, type OmzEnv, onError } from "../../core/index.ts";
import type { Setup } from "./machine.ts";
import type { StepId } from "./state.ts";
import { CODE, database, fixture } from "./testing.ts";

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

/// The TCP sockets of this process connected or connecting to `address:port` (IPv4), from /proc on Linux.
function ownSocketsTo(address: string, port: number): number {
  const own = new Set<string>();
  for (const fd of readdirSync("/proc/self/fd")) {
    try {
      const target = readlinkSync(`/proc/self/fd/${fd}`);
      const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
      if (inode !== undefined) own.add(inode);
    } catch {
      // Closed while we looked.
    }
  }
  const octets = address.split(".").map(Number).toReversed();
  const remote = `${octets.map((o) => o.toString(16).padStart(2, "0")).join("")}:${port.toString(16).padStart(4, "0")}`;
  let count = 0;
  for (const line of readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields[2]?.toUpperCase() === remote.toUpperCase() && own.has(fields[9] ?? "")) count += 1;
  }
  return count;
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

      const unreachable = { url: "postgres://u:p@127.0.0.1:1/omz" };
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

  test("an input step runs once at a time", async () => {
    const fx = fixture([]);
    // TEST-NET-1 drops the connection attempt, so the first request waits for its time limit.
    const slow = { url: "postgres://u:p@192.0.2.1:5432/omz" };
    const client = new AbortController();
    const first = post(fx.setup, "/api/setup/database", slow, client.signal);
    try {
      const deadline = Date.now() + 5000;
      while (statusOf(fx.setup, "database") !== "running") {
        expect(Date.now() < deadline).toBe(true);
        await Bun.sleep(10);
      }
      const [status, answer] = await post(fx.setup, "/api/setup/database", { url: "postgres://u:p@h/db" });
      expect([status, code(answer)]).toEqual([409, "setup_step_not_expected"]);
      // The attempt waits on the TCP handshake with TEST-NET-1 until it is dropped.
      const connecting = Date.now() + 2000;
      while (ownSocketsTo("192.0.2.1", 5432) === 0) {
        expect(Date.now() < connecting).toBe(true);
        await Bun.sleep(10);
      }

      // Rust: `first.abort()`, which drops the handler future in the connect attempt.
      const aborted = Date.now();
      client.abort();
      await first.catch(() => undefined);
      expect(Date.now() - aborted).toBeLessThan(1000);
      expect(ownSocketsTo("192.0.2.1", 5432)).toBe(0);
      // Nothing after the connect attempt ran: the step keeps the status it had, and nothing was saved.
      const state = fx.setup.state();
      expect(statusOf(fx.setup, "database")).toBe("running");
      // A running step is not asked for, so nothing is (until a restart, as in Rust).
      expect(state.needs ?? null).toBeNull();
      expect(fx.setup.app().dbIfAttached()).toBeUndefined();
      const saved = join(fx.dir.path(), "setup.json");
      expect(existsSync(saved) ? readFileSync(saved, "utf8") : "").not.toContain('"running"');
    } finally {
      client.abort();
      await first.catch(() => undefined);
      await fx.cleanup();
    }
  });

  test("a good database is attached and saved", async () => {
    const db = await database();
    if (db === undefined) {
      return;
    }
    const fx = fixture(["images"]);
    try {
      const [status, state] = await post(fx.setup, "/api/setup/database", { url: db.url });
      expect([status, status === 200 ? "" : JSON.stringify(state)]).toEqual([200, ""]);
      expect(state.steps[1].status).toBe("done");
      expect(state.steps[1].detail.startsWith("PostgreSQL ")).toBe(true);
      expect(fx.setup.app().dbIfAttached()).toBeDefined();
      expect(fx.setup.serviceEnv().dsn.url).toBe(db.url);
      const saved = Config.load(join(fx.dir.path(), "server.toml"));
      expect(saved.databaseUrl?.expose()).toBe(db.url);
    } finally {
      await fx.cleanup();
      await db.drop();
    }
  });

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
