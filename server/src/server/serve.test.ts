import { afterAll, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";

import {
  AppState,
  Config,
  emptyOpenApi,
  type ModuleSpec,
  type OmzEnv,
  type OpenApi,
  setupAuthenticator,
  SocketAddr,
} from "../core/index.ts";

// Missing modules imported by serve.ts are stubbed so configuration and error-path tests can run without the full tree.
// End-to-end tests require the real setup module and router, so they skip when either is missing.
const exists = (path: string): boolean => existsSync(new URL(path, import.meta.url));
const HAS_SETUP = exists("../modules/setup/index.ts");

function stubSpec(id: string) {
  return () => ({
    id,
    name: id,
    defaultEnabled: true,
    migrations: null,
    routes: () => new Hono(),
    openapi: emptyOpenApi,
  });
}

function stub(path: string, factory: () => Record<string, unknown>): void {
  if (!exists(path)) void mock.module(path, factory);
}

const nothing = (): Promise<void> => Promise.resolve();
const unavailable = (): Promise<never> => Promise.reject(new Error("module not available in this test"));

stub("../modules/notify/index.ts", () => ({ spec: stubSpec("notify"), serveBouncer: nothing, bouncer: nothing }));
stub("../modules/chat/index.ts", () => ({ spec: stubSpec("chat"), bootstrap: nothing }));
stub("../modules/vault/index.ts", () => ({ spec: stubSpec("vault"), bootstrap: nothing }));
stub("../modules/services/index.ts", () => ({
  spec: stubSpec("services"),
  start: () => {},
  internalAddrs: () => [],
  proxy: () => Promise.resolve(new Response(null, { status: 404 })),
  modules: () => Promise.resolve([]),
  isService: () => Promise.resolve(false),
  setState: unavailable,
  openapi: () => Promise.resolve(emptyOpenApi()),
}));
stub("../modules/tasks/index.ts", () => ({ spec: stubSpec("tasks"), start: () => {} }));
stub("../modules/proxmox/index.ts", () => ({ spec: stubSpec("proxmox"), start: () => {} }));
stub("../modules/erp/index.ts", () => ({ spec: stubSpec("erp"), start: () => {} }));
stub("../modules/sign/index.ts", () => ({ spec: stubSpec("sign"), start: () => {} }));
stub("../modules/docs/index.ts", () => ({ spec: stubSpec("docs"), start: () => ({ stop: () => Promise.resolve() }) }));
stub("../modules/identity/index.ts", () => ({
  spec: stubSpec("identity"),
  authenticator: () => setupAuthenticator,
  membership: () => () => Promise.resolve({ email: "", groups: [] }),
  bootstrap: nothing,
  reconfigure: nothing,
  setPublicUrl: nothing,
  configureGoogle: nothing,
  createApiKey: unavailable,
  createSession: unavailable,
  PUBLIC_URL_SETTING: "identity.public_url",
}));
stub("../modules/platform/index.ts", () => ({
  spec: stubSpec("platform"),
  dynamicOpenapi: unavailable,
}));
stub("../modules/people/index.ts", () => ({ spec: stubSpec("people"), createPerson: unavailable }));
stub("../modules/mcp/index.ts", () => ({
  ID: "mcp",
  spec: stubSpec("mcp"),
  routes: () => new Hono(),
  openapi: () => Promise.resolve(emptyOpenApi()),
}));
stub("../lib/update/index.ts", () => ({ CURRENT: "0.0.0", VERSION_HEADER: "x-omz-version" }));
stub("../modules/setup/index.ts", () => ({
  spec: stubSpec("setup"),
  prepare: unavailable,
  start: unavailable,
  localAdmin: { rotate: () => {}, actor: () => undefined },
  hostnames: { front: () => async (_c: unknown, next: () => Promise<void>) => next(), portApp: () => new Hono() },
  SetupError: Error,
  parseClientHello: () => null,
}));
stub("./router.ts", () => ({ router: () => new Hono() }));
stub("./index.ts", () => ({ boot: unavailable }));

const { describeLater, errorChain, prepareDescription, serve, serveCommand, ServeError } = await import("./serve.ts");
const { describe: describeApi } = await import("../modules/mcp/index.ts");
const { cacheOf } = await import("../modules/mcp/mount.ts");

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omz-serve-"));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/// Runs `work` while capturing and printing everything written to stderr.
async function withStderr<T>(work: () => Promise<T>): Promise<[T, string]> {
  const original = process.stderr.write.bind(process.stderr);
  let captured = "";
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    captured += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    return (original as (chunk: string | Uint8Array, ...rest: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  try {
    const result = await work();
    return [result, captured];
  } finally {
    process.stderr.write = original;
  }
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/// Whether `work` settles within `ms`, as `tokio::time::timeout`.
async function within<T>(work: Promise<T>, ms: number): Promise<{ done: true; value: T } | { done: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ done: false }>((resolve) => {
    timer = setTimeout(() => resolve({ done: false }), ms);
  });
  try {
    return await Promise.race([work.then((value) => ({ done: true as const, value })), late]);
  } finally {
    clearTimeout(timer);
  }
}

describe("serve command", () => {
  test("serve with a broken config exits 1", async () => {
    const dir = tempDir();
    const config = join(dir, "server.toml");
    writeFileSync(config, "listen = 7\n");
    const [code, stderr] = await withStderr(() => serveCommand(config));
    expect(code).toBe(1);
    expect(stderr).toContain("invalid config file");
    expect(stderr).toContain(`error: loading ${config}: invalid config file ${config}`);
  });

  test("errors print as anyhow's chain", () => {
    const taken = Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE", errno: -98 });
    const listen = ServeError.listen(SocketAddr.of("127.0.0.1", 7443), taken);
    expect(listen.message).toBe("cannot serve on 127.0.0.1:7443");
    expect(listen.kind).toBe("listen");
    expect(listen.chain()).toBe("cannot serve on 127.0.0.1:7443: listen EADDRINUSE");
    const setup = ServeError.setup({ chain: () => "cannot write /x: EACCES: permission denied" });
    expect(setup.message).toBe("setup failed");
    expect(errorChain(setup)).toBe("setup failed: cannot write /x: EACCES: permission denied");
    const core = ServeError.core(new Error("database error", { cause: new Error("connection refused") }));
    expect(core.message).toBe("database error");
    expect(errorChain(core)).toBe("database error: connection refused");
    expect(ServeError.signals(new Error("no")).chain()).toBe("cannot listen for shutdown signals: no");
    expect(ServeError.core(listen)).toBe(listen);
  });
});

/// A config whose bundled services have URLs, so preparing needs no K3s node.
function setupConfig(dir: string, port: number, internalPort: number): Config {
  const config = Config.default();
  config.listen = SocketAddr.of("127.0.0.1", port);
  config.dataDir = dir;
  config.services.internalPort = internalPort;
  config.keycloak.url = "http://192.0.2.10:30900/kc";
  config.vault.url = "http://192.0.2.10:30901";
  config.zulip.url = "http://192.0.2.10:30902";
  config.runtime.keycloakHealthUrl = "http://192.0.2.10:30900/kc/health/ready";
  return config;
}

const e2e = HAS_SETUP;
if (!e2e) {
  process.stderr.write(
    "skipped: the end-to-end serve tests need server/src/modules/setup/index.ts\n",
  );
}

describe("serve end to end", () => {
  test(
    "serves setup over pinned https until the drain",
    async () => {
      if (!e2e) return;
      const setupPath = "../modules/setup/index.ts";
      const setupModule: unknown = await import(setupPath);
      const { client: setupClient, pairing } = setupModule as unknown as {
        client: {
          pinnedClient(fingerprint: string): (url: string, init?: RequestInit) => Promise<Response>;
          health(client: unknown, base: string): Promise<{ ok: boolean; mode: string; version: string }>;
          fetchState(
            client: unknown,
            base: string,
            token?: string,
          ): Promise<{ pairing_code?: string | null; needs?: string | null; steps: Array<{ id: string }> }>;
        };
        pairing: {
          load(dataDir: string): { p: number; t: string; f: string };
          PairingCode: { encode(code: { p: number; t: string; f: string }): string };
        };
      };
      const dir = tempDir();
      const port = await freePort();
      const config = setupConfig(dir, port, await freePort());
      const path = join(dir, "server.toml");
      const drain = Promise.withResolvers<void>();
      const server = serve(config, path, { stop: drain.promise });
      server.catch(() => {});
      try {
        const deadline = Date.now() + 20_000;
        let code: { p: number; t: string; f: string } | undefined;
        while (code === undefined) {
          try {
            code = pairing.load(dir);
          } catch {
            expect(Date.now() < deadline).toBe(true);
            await Bun.sleep(50);
          }
        }
        expect(code.p).toBe(port);
        expect(code.t.length).toBe(43);
        const saved = Config.load(path);
        expect(saved.setupToken?.expose()).toBe(code.t);
        expect(saved.keycloak.adminPassword).toBeDefined();

        const base = `https://127.0.0.1:${port}`;
        const client = setupClient.pinnedClient(code.f);
        let healthy: { ok: boolean; mode: string } | undefined;
        while (healthy === undefined) {
          try {
            healthy = await setupClient.health(client, base);
          } catch {
            expect(Date.now() < deadline).toBe(true);
            await Bun.sleep(50);
          }
        }
        expect(healthy.ok).toBe(true);
        expect(healthy.mode).toBe("setup");

        const anonymous = await setupClient.fetchState(client, base);
        expect(anonymous.pairing_code ?? null).toBeNull();
        expect(anonymous.needs).toBe("database");
        expect(anonymous.steps[0]?.id).toBe("images");
        const holder = await setupClient.fetchState(client, base, code.t);
        expect(holder.pairing_code).toBe(pairing.PairingCode.encode(code));
        const wrong = await setupClient.fetchState(client, base, "wrong").then(
          () => undefined,
          (error: unknown) => error as { variant?: { kind?: string; status?: number } },
        );
        expect(wrong?.variant?.kind).toBe("Status");
        expect(wrong?.variant?.status).toBe(401);
        const stranger = setupClient.pinnedClient("0".repeat(64));
        const refused = await setupClient.health(stranger, base).then(
          () => undefined,
          (error: unknown) => error as { variant?: { kind?: string } },
        );
        expect(refused?.variant?.kind).toBe("Http");

        const post = (token: string | undefined, url: string): Promise<Response> =>
          client(`${base}/api/setup/database`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token === undefined ? {} : { authorization: `Setup ${token}` }),
            },
            body: JSON.stringify({ url }),
          });
        expect((await post(undefined, "postgres://u:p@h/db")).status).toBe(401);
        const bad = await post(code.t, "nope");
        expect(bad.status).toBe(400);
        const body = (await bad.json()) as { error: { code: string } };
        expect(body.error.code).toBe("invalid_database_url");
      } finally {
        drain.resolve();
      }
      const stopped = await within(server, 5000);
      expect(stopped.done).toBe(true);
    },
    60_000,
  );

  test(
    "serve answers health over TLS, logs its fingerprint and stops on the drain",
    async () => {
      if (!e2e) return;
      const dir = tempDir();
      const port = await freePort();
      const path = join(dir, "server.toml");
      // The service URLs are given, so preparing needs no K3s node.
      writeFileSync(
        path,
        `listen = "127.0.0.1:${port}"\ndata_dir = "${dir}"\n` +
          '[keycloak]\nurl = "http://192.0.2.10:30900/kc"\n[vault]\nurl = "http://192.0.2.10:30901"\n' +
          '[zulip]\nurl = "http://192.0.2.10:30902"\n[runtime]\nkeycloak_health_url = "http://192.0.2.10:30900/kc/health/ready"\n',
      );
      const before = { url: process.env["OMZ_DATABASE_URL"], ip: process.env["OMZ_PUBLIC_IP"] };
      delete process.env["OMZ_DATABASE_URL"];
      process.env["OMZ_PUBLIC_IP"] = "none";
      const drain = Promise.withResolvers<void>();
      try {
        const config = Config.load(path);
        config.services.internalPort = await freePort();
        const [stopped, log] = await withStderr(async () => {
          const server = serve(config, path, { stop: drain.promise });
          server.catch(() => {});
          try {
            const deadline = Date.now() + 10_000;
            let body: { ok?: boolean; mode?: string; version?: string } | undefined;
            while (body === undefined) {
              try {
                const answer = await fetch(`https://127.0.0.1:${port}/healthz`, { tls: { rejectUnauthorized: false } });
                body = (await answer.json()) as typeof body;
              } catch {
                expect(Date.now() < deadline).toBe(true);
                await Bun.sleep(100);
              }
            }
            expect(body?.ok).toBe(true);
            expect(body?.mode).toBe("setup");
            expect(typeof body?.version).toBe("string");
          } finally {
            drain.resolve();
          }
          return within(server, 5000);
        });
        expect(stopped.done).toBe(true);
        expect(log).toContain("fingerprint=");
        expect(log).toContain("serving");
        expect(log).toContain("shutting down");
        expect(existsSync(join(dir, "tls/cert.pem"))).toBe(true);
      } finally {
        if (before.url === undefined) delete process.env["OMZ_DATABASE_URL"];
        else process.env["OMZ_DATABASE_URL"] = before.url;
        if (before.ip === undefined) delete process.env["OMZ_PUBLIC_IP"];
        else process.env["OMZ_PUBLIC_IP"] = before.ip;
      }
    },
    60_000,
  );
});

/// A module with one GET operation whose fragment counts how often it is built; `broken` makes it throw.
function counted(id: string, broken = false): { spec: ModuleSpec; calls: () => number } {
  let calls = 0;
  const doc = (): OpenApi => {
    calls += 1;
    if (broken) throw new Error("no fragment");
    return {
      openapi: "3.1.0",
      info: { title: "", version: "" },
      paths: { [`/api/v1/${id}/items`]: { get: { operationId: `${id}.list`, responses: { "200": { description: "ok" } } } } },
    };
  };
  const spec: ModuleSpec = {
    id,
    name: id,
    defaultEnabled: true,
    migrations: null,
    routes: () => new Hono<OmzEnv>(),
    openapi: doc,
  };
  return { spec, calls: () => calls };
}

describe("the API description before serving", () => {
  test("the description and the MCP catalog are built once at the start and reused", async () => {
    const a = counted("a");
    const state = new AppState(Config.default(), [a.spec], setupAuthenticator);
    await prepareDescription(state);
    expect(a.calls()).toBe(1);
    const cache = cacheOf(state);
    const built = await describeApi(state);
    expect(cache.source).toBe(built);
    expect(cache.catalog?.byName.get("a_list")?.path).toBe("/api/v1/a/items");
    expect(await describeApi(state)).toBe(built);
    expect(a.calls()).toBe(1);
  });

  test("callers that need the description while it is built share that build, and requests run between modules", async () => {
    // What ran, in order: a module making its fragment (its id), or a waiting callback ("r").
    const order: string[] = [];
    const made = ["a", "b", "c", "d", "e"].map((id) => counted(id));
    const specs = made.map(
      (one): ModuleSpec => ({
        ...one.spec,
        openapi: () => {
          order.push(one.spec.id);
          return one.spec.openapi();
        },
      }),
    );
    const state = new AppState(Config.default(), specs, setupAuthenticator);
    // A callback that waits for the thread, queued again each time it runs, stands in for requests.
    let waiting = true;
    const request = (): void => {
      order.push("r");
      if (waiting) setImmediate(request);
    };
    setImmediate(request);
    const [first, second] = await Promise.all([describeApi(state), describeApi(state)]);
    waiting = false;
    expect(second).toBe(first);
    expect(made.map((one) => one.calls())).toEqual([1, 1, 1, 1, 1]);
    // Between two modules a waiting callback ran: the build never holds the thread for more than one module.
    const modules = order.filter((entry) => entry !== "r");
    expect(modules).toEqual(["a", "b", "c", "d", "e"]);
    for (const [index, id] of modules.slice(1).entries()) {
      const before = order.indexOf(modules[index] ?? "");
      expect(order.slice(before, order.indexOf(id))).toContain("r");
    }
  });

  test("the description waits while the start's requests are answered, and a caller that needs it builds it at once", async () => {
    const a = counted("a");
    const state = new AppState(Config.default(), [a.spec], setupAuthenticator);
    const later = describeLater(state, 60_000);
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(a.calls()).toBe(0);
    const built = await describeApi(state);
    expect(a.calls()).toBe(1);
    later.cancel();
    await later.built;
    expect(await describeApi(state)).toBe(built);
    expect(a.calls()).toBe(1);
  });

  test("without a caller, the description and the MCP catalog are built after the wait", async () => {
    const a = counted("a");
    const state = new AppState(Config.default(), [a.spec], setupAuthenticator);
    const later = describeLater(state, 1);
    expect(a.calls()).toBe(0);
    await later.built;
    expect(a.calls()).toBe(1);
    expect(cacheOf(state).catalog?.byName.get("a_list")?.path).toBe("/api/v1/a/items");
  });

  test("a description that cannot be built does not stop the start", async () => {
    const a = counted("a", true);
    const state = new AppState(Config.default(), [a.spec], setupAuthenticator);
    await prepareDescription(state);
    expect(a.calls()).toBe(1);
    expect(cacheOf(state).catalog).toBeNull();
    await expect(describeApi(state)).rejects.toThrow("no fragment");
  });
});
