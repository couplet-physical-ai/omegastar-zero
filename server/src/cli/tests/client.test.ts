
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { Hono, type Context } from "hono";

import {
  Actor,
  AppState,
  Config,
  OmzError,
  actorOf,
  type Authenticator,
  type ModuleSpec,
  type OmzEnv,
} from "../../core/index.ts";
import { PairingCode, fingerprintOf } from "../../lib/profile/index.ts";
import { spec as mcpSpec } from "../../modules/mcp/index.ts";
import { router } from "../../server/index.ts";
import { TempDir, omzero, utf8, type Output } from "./support/omzero.ts";
import { selfSigned } from "./support/tls.ts";
import { readZipEntry, zipOf } from "./support/zip.ts";

const NIL = "00000000-0000-0000-0000-000000000000";
const TIMEOUT = 120_000;

type Json = unknown;

/// `GET /api/v1/test/items/{id}`: read one item.
function getItem(c: Context<OmzEnv>): Response {
  const actor = actorOf(c);
  const id = c.req.param("id") ?? "";
  const verbose = c.req.query("verbose");
  let flag: boolean | null;
  if (verbose === undefined) flag = null;
  else if (verbose === "true") flag = true;
  else if (verbose === "false") flag = false;
  else throw OmzError.badRequest("bad_query", "Failed to deserialize query string");
  return c.json({ id, verbose: flag, actor: actor.kind() });
}

/// `POST /api/v1/test/items`: create an item.
async function createItem(c: Context<OmzEnv>): Promise<Response> {
  const item = (await c.req.json()) as { name: string };
  if (item.name === "") {
    throw OmzError.badRequest("empty_name", "name is empty");
  }
  return c.json({ name: item.name }, 201);
}

/// The archive `zipItem` answers: one file holding bytes that are not UTF-8.
const ITEM = Uint8Array.from([0xff, 0xfe, 0x00, 0x9c, 0x80, "x".charCodeAt(0)]);

function archive(): Uint8Array {
  return zipOf([["item.bin", ITEM]]);
}

/// `GET /api/v1/test/items/{id}/zip`: download one item as a zip.
function zipItem(_c: Context<OmzEnv>): Response {
  return new Response(archive(), { headers: { "content-type": "application/zip" } });
}

/// What `#[derive(OpenApi)] #[openapi(paths(get_item, create_item, zip_item))] struct TestApi` produces.
function testApi(): Json {
  const id = { name: "id", in: "path", required: true, schema: { type: "string" } };
  return {
    openapi: "3.1.0",
    info: { title: "omzero", version: "" },
    paths: {
      "/api/v1/test/items": {
        post: {
          tags: ["test"],
          summary: "Create an item",
          operationId: "test.create",
          requestBody: {
            content: { "application/json": { schema: { $ref: "#/components/schemas/NewItem" } } },
            required: true,
          },
          responses: { "201": { description: "Created" } },
        },
      },
      "/api/v1/test/items/{id}": {
        get: {
          tags: ["test"],
          summary: "Read one item",
          operationId: "test.get",
          parameters: [id, { name: "verbose", in: "query", required: false, schema: { type: "boolean" } }],
          responses: { "200": { description: "The item" } },
        },
      },
      "/api/v1/test/items/{id}/zip": {
        get: {
          tags: ["test"],
          summary: "Download one item as a zip",
          operationId: "test.zip",
          parameters: [id],
          responses: { "200": { description: "The zip" } },
        },
      },
    },
    components: {
      schemas: {
        NewItem: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
      },
    },
  };
}

/// `utoipa::openapi::OpenApi::default()`.
function emptyApi(): Json {
  return { openapi: "3.1.0", info: { title: "", version: "" }, paths: {} };
}

function testRoutes(_state: AppState): Hono<OmzEnv> {
  return new Hono<OmzEnv>()
    .get("/api/v1/test/items/:id/zip", zipItem)
    .get("/api/v1/test/items/:id", getItem)
    .post("/api/v1/test/items", createItem);
}

function requireKind(actor: Actor, kind: string): void {
  if (actor.kind() !== kind) throw OmzError.unauthorized();
}

/// Polls of `/api/setup/state` per setup token, so each test follows its own server story.
const POLLS = new Map<string, number>();

function running(progress: number): Json {
  return {
    phase: "images",
    steps: [{ id: "images", label: "Download images", status: "running", progress, detail: "" }],
    needs: null,
    done: false,
  };
}

/// Token `slow…` runs once and then waits for the database; `stuck` never settles;
/// anything else waits for the database right away.
function setupState(c: Context<OmzEnv>): Response {
  requireKind(actorOf(c), "setup");
  const header = c.req.header("authorization");
  const token = header?.startsWith("Setup ") ? header.slice("Setup ".length) : "";
  const polls = (POLLS.get(token) ?? 0) + 1;
  POLLS.set(token, polls);
  const waiting = {
    phase: "database",
    steps: [
      { id: "images", label: "Download images", status: "done", progress: 100, detail: "" },
      { id: "db", label: "Database", status: "pending", progress: 0, detail: "" },
    ],
    needs: "database",
    done: false,
  };
  let answer: Json;
  if (token === "stuck") answer = running(polls);
  else if (token.startsWith("slow") && polls === 1) answer = running(10);
  else answer = waiting;
  return c.json(answer as object);
}

async function setupEcho(c: Context<OmzEnv>): Promise<Response> {
  requireKind(actorOf(c), "setup");
  const body: Json = await c.req.json();
  return c.json({ received: body });
}

async function setupAdmin(c: Context<OmzEnv>): Promise<Response> {
  requireKind(actorOf(c), "setup");
  const body: Json = await c.req.json();
  expect(body).toEqual({ name: "Ada", email: "ada@example.com", password: "pw" });
  return c.json({ api_key: "omz_k_test", session: "omz_s_sess" });
}

async function login(c: Context<OmzEnv>): Promise<Response> {
  const body: Json = await c.req.json();
  if (Bun.deepEquals(body, { email: "ada@example.com", password: "pw" }, true)) {
    return c.json({ session: "omz_s_sess", user: {} });
  }
  throw OmzError.unauthorized();
}

async function createKey(c: Context<OmzEnv>): Promise<Response> {
  requireKind(actorOf(c), "user");
  const body: Json = await c.req.json();
  expect(body).toEqual({ name: "omzero 127.0.0.1" });
  return c.json({ id: NIL, token: "omz_k_test" }, 201);
}

function platformRoutes(_state: AppState): Hono<OmzEnv> {
  return new Hono<OmzEnv>()
    .get("/api/setup/state", setupState)
    .post("/api/setup/database", setupEcho)
    .post("/api/setup/domain", setupEcho)
    .post("/api/setup/sso", setupEcho)
    .post("/api/setup/admin", setupAdmin)
    .post("/api/auth/login", login)
    .post("/api/keys", createKey);
}

function specs(): ModuleSpec[] {
  return [
    {
      id: "test",
      name: "Test",
      defaultEnabled: true,
      migrations: undefined,
      routes: testRoutes,
      openapi: testApi,
    },
    {
      id: "fake",
      name: "Fake setup and identity",
      defaultEnabled: true,
      migrations: undefined,
      routes: platformRoutes,
      openapi: emptyApi,
    },
    mcpSpec(),
  ] as ModuleSpec[];
}

const authenticate: Authenticator = async (_state: AppState, headers: Headers): Promise<Actor> => {
  const value = headers.get("authorization");
  if (value === null) return Actor.anonymous();
  if (value === "Bearer omz_k_test") {
    return Actor.apiKey({ key_id: NIL, owner: NIL, scopes: ["admin"] });
  }
  if (value === "Bearer omz_s_sess") {
    return Actor.user({ id: NIL, email: "ada@example.com", roles: ["admin"] });
  }
  if (value.startsWith("Setup ")) return Actor.setup();
  throw OmzError.unauthorized();
};

/// Servers started by the running test, stopped when it ends.
const servers: Array<{ stop(force?: boolean): unknown }> = [];
/// Home directories of the running test, removed when it ends.
const homes: TempDir[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const home of homes.splice(0)) home[Symbol.dispose]();
});

/// `omz_server::router(state)` as a `Bun.serve` fetch handler. The Bun server goes along as Hono's env,
/// where the router finds the peer address.
async function app(): Promise<(request: Request, server: unknown) => Response | Promise<Response>> {
  const state = AppState.new(Config.default(), specs(), authenticate);
  const built = await router(state);
  return (request: Request, server: unknown) => built.fetch(request, server);
}

type Env = "Key" | "BadKey" | "File";

/// The server in this process on plain HTTP, and a home directory for the command.
class Fixture {
  constructor(
    readonly url: string,
    readonly home: TempDir,
  ) {}

  profiles(): string {
    return join(this.home.path, "config/omegastar-zero/profiles.toml");
  }

  setupProfile(token: string): void {
    mkdirSync(dirname(this.profiles()), { recursive: true });
    writeFileSync(
      this.profiles(),
      `current = "vm"\n[profiles.vm]\nurl = "${this.url}"\nsetup_token = "${token}"\n`,
    );
  }

  port(): string {
    return this.url.split(":").pop() ?? "";
  }

  cache(): string {
    return join(this.home.path, `cache/omegastar-zero/openapi-127.0.0.1_${this.port()}.json`);
  }

  /// Renames `test.get` to `test.cached` and hides `test.create` in the cached spec.
  doctorCache(): void {
    const text = readFileSync(this.cache(), "utf8");
    const changed = text.replaceAll('"test.get"', '"test.cached"').replaceAll('"test.create"', '"test.gone"');
    expect(changed).not.toBe(text);
    writeFileSync(this.cache(), changed);
  }

  run(args: readonly string[], env: Env, stdin?: string): Promise<Output> {
    const set: Record<string, string> = {
      HOME: this.home.path,
      XDG_CONFIG_HOME: join(this.home.path, "config"),
      XDG_CACHE_HOME: join(this.home.path, "cache"),
    };
    const remove = ["OMZ_PROFILE", "OMZ_FINGERPRINT", "OMZ_PASSWORD"];
    switch (env) {
      case "Key":
        set.OMZ_URL = this.url;
        set.OMZ_API_KEY = "omz_k_test";
        break;
      case "BadKey":
        set.OMZ_URL = this.url;
        set.OMZ_API_KEY = "omz_k_bad";
        break;
      case "File":
        remove.push("OMZ_URL", "OMZ_API_KEY");
        break;
    }
    return omzero(args, { set, remove, stdin: stdin ?? "", timeoutMs: 90_000 });
  }
}

async function fixture(): Promise<Fixture> {
  const fetch = await app();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  servers.push(server);
  const home = new TempDir();
  homes.push(home);
  return new Fixture(`http://127.0.0.1:${server.port}`, home);
}

/// The same server over TLS with a fresh self-signed certificate, as a pairing code.
async function tlsServer(token: string): Promise<string> {
  const fetch = await app();
  const { cert, key, der } = selfSigned(["localhost"]);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { cert, key }, fetch });
  servers.push(server);
  const port = server.port;
  if (port === undefined) throw new Error("the TLS server has no port");
  return new PairingCode({
    version: 1,
    hosts: ["127.0.0.2", "127.0.0.1"],
    port,
    token,
    fingerprint: fingerprintOf(der),
  }).encode();
}

function out(output: Output): string {
  return utf8(output.stdout);
}

function err(output: Output): string {
  return utf8(output.stderr);
}

function json(text: string): Json {
  return JSON.parse(text) as Json;
}

/// `serde_json::to_value(toml::Table)` of the profiles file.
function readProfiles(path: string): Record<string, any> {
  return Bun.TOML.parse(readFileSync(path, "utf8")) as Record<string, any>;
}

describe("client", () => {
  test("generated commands call the api", async () => {
    const f = await fixture();
    const answer = await f.run(["test", "get", "a b", "--verbose", "true", "--json"], "Key");
    expect(answer.code, err(answer)).toBe(0);
    expect(json(out(answer))).toEqual({ id: "a b", verbose: true, actor: "api_key" });
    const cache = join(f.home.path, `cache/omegastar-zero/openapi-127.0.0.1_${f.port()}.json`);
    const cached = json(readFileSync(cache, "utf8")) as Record<string, any>;
    const items: unknown = cached.paths["/api/v1/test/items"];
    expect(typeof items === "object" && items !== null && !Array.isArray(items)).toBe(true);

    const human = await f.run(["test", "get", "7"], "Key");
    expect(out(human)).toBe("actor    api_key\nid       7\nverbose\n");

    const created = await f.run(["--json", "test", "create", "--data", '{"name":"x"}'], "Key");
    expect(out(created).trim()).toBe('{\n  "name": "x"\n}');
  }, TIMEOUT);

  test("api errors exit 1 and usage errors exit 2", async () => {
    const f = await fixture();
    const refused = await f.run(["test", "create", "--data", '{"name":""}'], "Key");
    expect(refused.code).toBe(1);
    expect(err(refused)).toBe(
      "error: 400 empty_name: name is empty\nhint: Check the request against the API reference.\n",
    );
    const unknown = await f.run(["test", "nope"], "Key");
    expect(unknown.code).toBe(2);
    expect(err(unknown).includes("test get"), err(unknown)).toBe(true);
    const missing = await f.run(["test", "get"], "Key");
    expect(missing.code).toBe(2);
    expect(err(missing).includes("missing required argument `id`"), err(missing)).toBe(true);
    // A refused generated command points at its own help.
    expect(err(missing).includes("omzero test get --help"), err(missing)).toBe(true);
    const noServer = await f.run(["api", "GET", "/api/modules"], "File");
    expect(noServer.code).toBe(1);
    expect(err(noServer).includes("no server configured"), err(noServer)).toBe(true);
  }, TIMEOUT);

  test("generated commands explain themselves", async () => {
    const f = await fixture();
    const group = await f.run(["test", "--help"], "Key");
    expect(group.code, err(group)).toBe(0);
    expect(out(group).includes("  test get"), out(group)).toBe(true);
    expect(out(group).includes("  test create"), out(group)).toBe(true);
    const one = await f.run(["test", "get", "-h"], "Key");
    expect(one.code, err(one)).toBe(0);
    expect(out(one)).toBe(
      "Usage: omzero test get [options] <id>\n\nRead one item\nGET /api/v1/test/items/{id}\n\nOptions:\n  --verbose <boolean>\n",
    );
    const create = await f.run(["test", "create", "--help"], "Key");
    expect(create.code, err(create)).toBe(0);
    // The body's fields and a call that sends the required ones.
    expect(out(create).includes("Body fields:\n  name  string, required\n"), out(create)).toBe(true);
    expect(out(create).includes(`omzero test create --data '{"name": "…"}'`), out(create)).toBe(true);
  }, TIMEOUT);

  test("a zip answer reaches stdout byte for byte", async () => {
    const f = await fixture();
    const generated = await f.run(["test", "zip", "7"], "Key");
    expect(generated.code, err(generated)).toBe(0);
    expect(generated.stdout).toEqual(archive());
    const raw = await f.run(["api", "GET", "/api/v1/test/items/7/zip"], "Key");
    expect(raw.code, err(raw)).toBe(0);
    expect(raw.stdout).toEqual(archive());
    const inner = await readZipEntry(generated.stdout, "item.bin");
    expect(inner).toEqual(ITEM);
  }, TIMEOUT);

  test("api sends any request", async () => {
    const f = await fixture();
    const modules = await f.run(["api", "GET", "/api/modules", "--json"], "Key");
    const value = json(out(modules)) as Record<string, any>;
    expect(value.items[0].id).toBe("test");
    const body = join(f.home.path, "body.json");
    writeFileSync(body, '{"name":"from file"}');
    const data = `@${body}`;
    const created = await f.run(["api", "post", "/api/v1/test/items", "--data", data], "Key");
    expect(out(created)).toBe("name  from file\n");
    const bad = await f.run(["api", "GE T", "/x"], "Key");
    expect(bad.code).toBe(2);
  }, TIMEOUT);

  test("mcp bridges stdio to the server", async () => {
    const f = await fixture();
    const input = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "test_get", arguments: { id: "9" } },
      },
    ]
      .map((value) => JSON.stringify(value))
      .join("\n");
    const output = await f.run(
      ["mcp"],
      "Key",
      `${input}\n${JSON.stringify({ jsonrpc: "2.0", id: 78, error: { code: 1, message: "x" } })}\nnot json\n`,
    );
    expect(output.code, err(output)).toBe(0);
    const replies = out(output)
      .split("\n")
      .filter((line, index, all) => !(line === "" && index === all.length - 1))
      .map((line) => json(line) as Record<string, any>);
    expect(replies.length, JSON.stringify(replies)).toBe(4);
    expect(replies[0]?.result?.serverInfo?.name).toBe("omegastar-zero");
    const names = ((replies[1]?.result?.tools ?? []) as Array<{ name: string }>).map((tool) => tool.name);
    expect(names).toEqual(["whoami", "list_modules", "api_request", "test_create", "test_get", "test_zip"]);
    expect(replies[2]?.result.structuredContent).toEqual({ id: "9", verbose: null, actor: "api_key" });
    expect(replies[3]?.error.code).toBe(-32700);
  }, TIMEOUT);

  test("mcp reports transport failures as errors", async () => {
    const f = await fixture();
    const answer = JSON.stringify({ jsonrpc: "2.0", id: 9, result: {} });
    const request = JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" });
    const output = await f.run(["mcp"], "BadKey", `${answer}\n\n${request}\n`);
    const reply = json(out(output).trim()) as Record<string, any>;
    expect(reply.id).toBe(5);
    expect(reply.error.code).toBe(-32603);
    expect((reply.error.message as string).includes("401"), JSON.stringify(reply)).toBe(true);
  }, TIMEOUT);

  test("login saves a profile with a new key", async () => {
    const f = await fixture();
    const signedIn = await f.run(
      ["login", "--url", f.url, "--email", "ada@example.com", "--password", "pw"],
      "File",
    );
    expect(signedIn.code, err(signedIn)).toBe(0);
    const saved = readProfiles(f.profiles());
    expect(saved.current).toBe("127.0.0.1");
    expect(saved.profiles["127.0.0.1"].api_key).toBe("omz_k_test");
    expect(saved.profiles["127.0.0.1"].session).toBe("omz_s_sess");

    const me = await f.run(["test", "get", "1", "--json"], "File");
    expect(out(me).includes('"api_key"'), err(me)).toBe(true);

    const wrong = await f.run(
      ["login", "--url", f.url, "--email", "ada@example.com", "--password", "no"],
      "File",
    );
    expect(wrong.code).toBe(1);
    expect(err(wrong).includes("401 unauthorized"), err(wrong)).toBe(true);
  }, TIMEOUT);

  test("profile commands manage the file", async () => {
    const f = await fixture();
    for (const name of ["one", "two"]) {
      const signedIn = await f.run(
        [
          "login",
          "--url",
          f.url,
          "--email",
          "ada@example.com",
          "--password",
          "pw",
          "--profile",
          name,
        ],
        "File",
      );
      expect(signedIn.code, err(signedIn)).toBe(0);
    }
    const list = await f.run(["profile", "list"], "File");
    expect(out(list)).toBe(`  one                  ${f.url}\n* two                  ${f.url}\n`);
    const used = await f.run(["profile", "use", "one"], "File");
    expect(used.code).toBe(0);
    const show = await f.run(["profile", "show"], "File");
    expect(out(show)).toBe(
      `name         one\nurl          ${f.url}\nfingerprint  \napi_key      omz_k_test…\nsession      omz_s_sess…\nsetup_token  \n`,
    );
    const removed = await f.run(["profile", "remove", "one"], "File");
    expect(removed.code).toBe(0);
    const saved = readProfiles(f.profiles());
    expect("current" in saved).toBe(false);
    expect("one" in saved.profiles).toBe(false);
    for (const args of [
      ["profile", "use", "nope"],
      ["profile", "show", "nope"],
      ["profile", "remove", "nope"],
    ]) {
      expect((await f.run(args, "File")).code, JSON.stringify(args)).toBe(2);
    }
  }, TIMEOUT);

  test("mcp config names the profile", async () => {
    const f = await fixture();
    const config = await f.run(["mcp", "config"], "Key");
    const text = out(config);
    expect(text.includes('"args": [\n        "mcp"\n      ]'), text).toBe(true);
    expect(text.includes('"OMZ_PROFILE": "default"'), text).toBe(true);
    expect(text.includes(`"url": "${f.url}/mcp"`), text).toBe(true);
    expect(
      text.includes("claude mcp add omegastar-zero-127-0-0-1 --env OMZ_PROFILE=default -- omzero mcp"),
      text,
    ).toBe(true);
  }, TIMEOUT);

  test("setup commands drive the setup api", async () => {
    const f = await fixture();
    f.setupProfile("tok");
    const status = await f.run(["setup", "status", "--wait", "--timeout", "5"], "File");
    expect(out(status)).toBe(
      "Setup 50%, waiting for: database (omzero setup database …)\n" +
        " ✓ Download images              100%\n" +
        " · Database                       0%\n",
    );
    const cases: Array<[string[], Json]> = [
      [["setup", "database", "postgres://u@db/x"], { url: "postgres://u@db/x" }],
      [["setup", "domain", "--skip"], { domain: null }],
      [["setup", "domain", "work.example.com"], { domain: "work.example.com" }],
      [
        ["setup", "sso", "--google-client-id", "id", "--google-client-secret", "s"],
        { google: { client_id: "id", client_secret: "s" } },
      ],
    ];
    for (const [given, sent] of cases) {
      const args = [...given, "--json"];
      const answer = await f.run(args, "File");
      expect(answer.code, `${JSON.stringify(args)}: ${err(answer)}`).toBe(0);
      expect(json(out(answer)), JSON.stringify(args)).toEqual({ received: sent });
    }
    const skip = await f.run(["setup", "sso", "--skip"], "File");
    expect(out(skip)).toBe("ok\n");
    const admin = await f.run(
      ["setup", "admin", "--name", "Ada", "--email", "ada@example.com", "--password", "pw"],
      "File",
    );
    expect(admin.code, err(admin)).toBe(0);
    const saved = readProfiles(f.profiles());
    expect(saved.profiles.vm.api_key).toBe("omz_k_test");
    expect(saved.profiles.vm.session).toBe("omz_s_sess");
    expect("setup_token" in saved.profiles.vm).toBe(false);
    const after = await f.run(["setup", "status"], "File");
    expect(after.code).toBe(1);
  }, TIMEOUT);

  test("setup pair rejects bad codes", async () => {
    const f = await fixture();
    const bad = await f.run(["setup", "pair", "OMZ9-abc"], "File");
    expect(bad.code).toBe(2);
    expect(err(bad).includes("OMZ1-"), err(bad)).toBe(true);
  }, TIMEOUT);

  test("login keeps a given fingerprint", async () => {
    const f = await fixture();
    const pin = "ab".repeat(32);
    for (const [name, fingerprint] of [
      ["blank", ""],
      ["pinned", pin],
    ] as const) {
      const signedIn = await f.run(
        [
          "login",
          "--url",
          f.url,
          "--email",
          "ada@example.com",
          "--password",
          "pw",
          "--profile",
          name,
          "--fingerprint",
          fingerprint,
        ],
        "File",
      );
      expect(signedIn.code, err(signedIn)).toBe(0);
    }
    const saved = readProfiles(f.profiles());
    expect("fingerprint" in saved.profiles.blank).toBe(false);
    expect(saved.profiles.pinned.fingerprint).toBe(pin);
  }, TIMEOUT);

  test("login by url shows the certificate and pins it once trusted", async () => {
    const f = await fixture();
    const code = PairingCode.parse(await tlsServer("tok"));
    const url = `https://127.0.0.1:${code.port}`;
    const args = (extra: readonly string[]): string[] => [
      "login",
      url,
      "--email",
      "ada@example.com",
      "--password",
      "pw",
      ...extra,
    ];
    const refused = await f.run(args([]), "File");
    expect(refused.code, err(refused)).toBe(2);
    const shown = (code.fingerprint.match(/.{1,2}/gs) ?? []).map((pair: string) => pair.toUpperCase()).join(":");
    expect(err(refused).includes(`SHA-256 fingerprint: ${shown}`), err(refused)).toBe(true);
    expect(err(refused).includes("pass --yes"), err(refused)).toBe(true);
    expect(existsSync(f.profiles())).toBe(false);

    const trusted = await f.run(args(["--yes"]), "File");
    expect(trusted.code, err(trusted)).toBe(0);
    const saved = readProfiles(f.profiles());
    expect(saved.profiles["127.0.0.1"].url).toBe(url);
    expect(saved.profiles["127.0.0.1"].fingerprint).toBe(code.fingerprint);
    expect(saved.profiles["127.0.0.1"].api_key).toBe("omz_k_test");

    const wrongPin = await f.run(args(["--fingerprint", "00".repeat(32), "--profile", "x"]), "File");
    expect(wrongPin.code, err(wrongPin)).toBe(1);
  }, TIMEOUT);

  test("login with a pairing code pins its certificate", async () => {
    const f = await fixture();
    const text = await tlsServer("tok");
    const code = PairingCode.parse(text);
    const signedIn = await f.run(["login", text, "--email", "ada@example.com", "--password", "pw"], "File");
    expect(signedIn.code, err(signedIn)).toBe(0);
    const saved = readProfiles(f.profiles());
    const profile = saved.profiles["127.0.0.1"];
    expect(profile.url).toBe(`https://127.0.0.1:${code.port}`);
    expect(profile.fingerprint).toBe(code.fingerprint);
    const bad = await f.run(["login", "OMZ1-!!", "--email", "a@b.c", "--password", "pw"], "File");
    expect(bad.code, err(bad)).toBe(2);
    const none = await f.run(["login", "--email", "a@b.c", "--password", "pw"], "File");
    expect(none.code, err(none)).toBe(2);
  }, TIMEOUT);

  test("setup pair saves the pinned server", async () => {
    const f = await fixture();
    const code = await tlsServer("tok");
    const paired = await f.run(["setup", "pair", code], "File");
    expect(paired.code, err(paired)).toBe(0);
    const saved = readProfiles(f.profiles());
    const profile = saved.profiles["127.0.0.1"];
    const decoded = PairingCode.parse(code);
    expect(profile.url).toBe(`https://127.0.0.1:${decoded.port}`);
    expect(profile.fingerprint).toBe(decoded.fingerprint);
    expect(profile.setup_token).toBe("tok");
    const status = await f.run(["setup", "status"], "File");
    expect(out(status).startsWith("Setup 50%, waiting for: database"), err(status)).toBe(true);
  }, TIMEOUT);

  test("setup status follows the server until it needs input", async () => {
    const f = await fixture();
    f.setupProfile("slow-once");
    const once = await f.run(["setup", "status"], "File");
    expect(out(once)).toBe("Setup 10%\n … Download images               10%\n");
    f.setupProfile("slow-wait");
    const waited = await f.run(["setup", "status", "--wait", "--timeout", "30"], "File");
    expect(waited.code, err(waited)).toBe(0);
    const text = out(waited);
    expect(text.startsWith("Setup 10%\n"), text).toBe(true);
    expect(text.includes("\nSetup 50%, waiting for: database"), text).toBe(true);
  }, TIMEOUT);

  test("setup status gives up after its timeout", async () => {
    const f = await fixture();
    f.setupProfile("stuck");
    // No wall clock to race: with no time at all, the first state is printed and the wait gives up right after it,
    // however long that request took. Which later polls print is setup_cmd.test's `milestone`.
    const stuck = await f.run(["setup", "status", "--wait", "--timeout", "0"], "File");
    expect(stuck.code).toBe(1);
    expect(out(stuck)).toBe("Setup 1%\n … Download images                1%\n");
    expect(err(stuck).includes("did not settle within 0 seconds"), err(stuck)).toBe(true);
  }, TIMEOUT);

  test("the cached spec is used until stale or refreshed", async () => {
    const f = await fixture();
    expect((await f.run(["test", "get", "1"], "Key")).code).toBe(0);
    f.doctorCache();
    const cached = await f.run(["test", "cached", "1", "--json"], "Key");
    expect(cached.code, err(cached)).toBe(0);

    const missing = await f.run(["test", "create", "--data", '{"name":"n"}'], "Key");
    expect(missing.code, err(missing)).toBe(0);
    const gone = await f.run(["test", "cached", "1"], "Key");
    expect(gone.code).toBe(2);

    f.doctorCache();
    const refreshed = await f.run(["test", "cached", "1", "--refresh"], "Key");
    expect(refreshed.code).toBe(2);

    f.doctorCache();
    const old = new Date(Date.now() - 7_200_000);
    utimesSync(f.cache(), statSync(f.cache()).atime, old);
    const stale = await f.run(["test", "cached", "1"], "Key");
    expect(stale.code).toBe(2);
  }, TIMEOUT);

  test("help reads the cached spec, an old one too when the server refuses or is down", async () => {
    const f = await fixture();
    // Nothing cached and a refused key: the error as before, on stderr with exit 1, and where help comes from.
    const refused = await f.run(["test", "--help"], "BadKey");
    expect(refused.code).toBe(1);
    expect(out(refused)).toBe("");
    expect(err(refused).startsWith("error: 401 unauthorized:"), err(refused)).toBe(true);
    expect(err(refused).includes("omzero login"), err(refused)).toBe(true);

    // A fresh cache answers module help without asking the server again.
    expect((await f.run(["test", "get", "1"], "Key")).code).toBe(0);
    f.doctorCache();
    const group = await f.run(["test", "--help"], "Key");
    expect(group.code, err(group)).toBe(0);
    expect(out(group).includes("\n  test cached "), out(group)).toBe(true);
    expect(out(group).includes("\n  test get "), out(group)).toBe(false);
    expect(err(group)).toBe("");

    // A stale cache still answers help when the server refuses the key, with a one-line note.
    utimesSync(f.cache(), statSync(f.cache()).atime, new Date(Date.now() - 7_200_000));
    const stale = await f.run(["test", "--help"], "BadKey");
    expect(stale.code, err(stale)).toBe(0);
    expect(out(stale).includes("\n  test cached "), out(stale)).toBe(true);
    expect(err(stale).startsWith("note: 401 unauthorized:"), err(stale)).toBe(true);
    expect(err(stale).trimEnd().split("\n")).toHaveLength(1);

    // And when the server is down, for a command's help too.
    await servers.pop()?.stop(true);
    const down = await f.run(["test", "cached", "--help"], "Key");
    expect(down.code, err(down)).toBe(0);
    expect(out(down).startsWith("Usage: omzero test cached [options] <id>\n"), out(down)).toBe(true);
    expect(err(down).startsWith("note: "), err(down)).toBe(true);
    // Anything but help still needs the server.
    const call = await f.run(["test", "cached", "1"], "Key");
    expect(call.code).toBe(1);
    expect(out(call)).toBe("");
  }, TIMEOUT);

  test("mcp uses the setup token before setup completes", async () => {
    const f = await fixture();
    f.setupProfile("tok");
    const call = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "api_request",
        arguments: { method: "GET", path: "/api/setup/state" },
      },
    };
    const output = await f.run(["mcp"], "File", `${JSON.stringify(call)}\n`);
    const reply = json(out(output).trim()) as Record<string, any>;
    expect(reply.result?.structuredContent?.needs, JSON.stringify(reply)).toBe("database");
  }, TIMEOUT);
});
