// Port of the tests in crates/omz-tasks/src/engine.rs.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, spyOn, test } from "bun:test";

import { AppState, compareUtf8, Config, K3S_CONFIG, Secret, setupAuthenticator } from "../../core/index.ts";
import { images, K3s, Runtime, ServiceSpec } from "../../lib/runtime/index.ts";
import { hooks as mentions } from "../mentions/index.ts";
import * as services from "../services/index.ts";
import { engines } from "../services/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { CA_FILE, ENGINE, type Inputs, ORIGIN, PORT, PRELOAD, service, shape, sideEngine, start } from "./engine.ts";

const ID = "tasks";

function inputs(): Inputs {
  return {
    databaseUrl: new Secret("postgres://r:pw@db:5432/omz_tasks"),
    databaseCa: null,
    authSecret: new Secret("auth"),
    notificationKey: new Secret("notify"),
  };
}

function env(spec: ServiceSpec, key: string): string | null {
  const container = spec.containers[0];
  if (container === undefined) return null;
  const plain = container.env.find(([name]: readonly [string, string]) => name === key);
  if (plain !== undefined) return plain[1];
  const hidden = container.secretEnv.find(([name]: readonly [string, Secret]) => name === key);
  return hidden === undefined ? null : hidden[1].expose();
}

const MANIFEST_HEADER = `# What the server applies on K3s for Tasks, in the namespace omz, rendered from the engine's service spec.
# The server applies it itself when an admin turns Tasks on; K3s pulls the image then. See docs/modules/tasks.md.
# Values in angle brackets stand for the secrets the server makes, which it sends base64-encoded under \`data\`.
# After changing the spec or the image: OMZ_WRITE_MANIFESTS=1 bun test src/modules/tasks/engine.test.ts (from server/)
`;

/** Secrets as `stringData`, so the placeholders read as themselves. */
function readable(item: unknown): unknown {
  const map = item as Record<string, unknown>;
  const data = map.data;
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    delete map.data;
    const plain: Record<string, string> = {};
    for (const [key, value] of Object.entries(data as Record<string, string>)) {
      plain[key] = Buffer.from(value, "base64").toString("utf8");
    }
    map.stringData = plain;
  }
  return map;
}

/** `serde_json::to_string_pretty` of a `Value`: two spaces, object keys in order. */
function pretty(value: unknown): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (typeof v === "object" && v !== null) {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v).toSorted(compareUtf8)) out[key] = sorted((v as Record<string, unknown>)[key]);
      return out;
    }
    return v;
  };
  return JSON.stringify(sorted(value), null, 2);
}

function renderedManifests(): string {
  const cluster = new K3s({
    program: "k3s",
    config: K3S_CONFIG,
    namespace: "omz",
    access: "cluster_ip",
    nodeAddress: "127.0.0.1",
    storageClass: undefined,
  });
  const spec = service({
    databaseUrl: new Secret("postgres://omz_svc_tasks:<database-password>@db.example.com:5432/omz_tasks"),
    databaseCa: null,
    authSecret: new Secret("<tasks-auth-secret>"),
    notificationKey: new Secret("<tasks-notification-key>"),
  });
  let text = MANIFEST_HEADER;
  for (const item of cluster.manifests(spec, ServiceSpec.fingerprint(spec))) {
    text += "---\n";
    text += pretty(readable(item));
    text += "\n";
  }
  return text;
}

describe("engine", () => {
  test("the api runs alone in its pod", () => {
    const spec = service(inputs());
    expect(spec.name).toBe("omz-tasks");
    const container = spec.containers[0];
    if (container === undefined) throw new Error("no container");
    expect([container.name, container.image]).toEqual(["tasks", images.KANEO]);
    expect(container.args).toEqual(["node", "-e", PRELOAD]);
    expect(container.memoryMib).toBe(1024);
    expect(container.readiness).toEqual({ kind: "Http", port: PORT, path: "/api/health" });
    for (const [key, value] of [
      ["OMZ_TASKS_PORT", "8480"],
      ["OMZ_TASKS_HOST", "0.0.0.0"],
      ["KANEO_CLIENT_URL", ORIGIN],
      ["KANEO_API_URL", "https://tasks.omz.invalid/api"],
      ["KANEO_INTERNAL_API_URL", "http://127.0.0.1:8480"],
      ["DISABLE_PASSWORD_REGISTRATION", "true"],
      ["KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS", "true"],
      ["DATABASE_POOL_MAX", "5"],
      ["DATABASE_URL", "postgres://r:pw@db:5432/omz_tasks"],
      ["AUTH_SECRET", "auth"],
      ["NOTIFICATION_SECRET_ENCRYPTION_KEY", "notify"],
    ] as const) {
      expect(env(spec, key), key).toBe(value);
    }
    expect(container.env.every(([key]: readonly [string, string]) => key !== "DATABASE_URL")).toBe(true);
    expect(env(spec, "DISABLE_LOGIN_FORM")).toBeNull();
    expect(env(spec, "DATABASE_CA")).toBeNull();
    expect(spec.ports[0]).toEqual({ name: "http", port: PORT });
    expect(PRELOAD.includes("OMZ_TASKS_PORT") && PRELOAD.includes("process.argv[1]=")).toBe(true);
    const at = images.KANEO.lastIndexOf(":");
    const [path, tag] = [images.KANEO.slice(0, at), images.KANEO.slice(at + 1)];
    expect(at > 0 && path.includes("/") && /^\d/.test(tag), images.KANEO).toBe(true);
  });

  test("start hands the engine to services and tasks to mentions", () => {
    const state = new AppState(Config.default(), [], setupAuthenticator);
    start(state);
    expect(engines.find(ID)?.id()).toBe(ID);
    expect(mentions.find("task")?.module()).toBe(ID);
  });

  test("the engine's logs hand the services.logs request's signal to the log reader", async () => {
    const state = new AppState(Config.default(), [], setupAuthenticator);
    const seen: unknown[][] = [];
    const reader = { logs: (...args: unknown[]) => (seen.push(args), Promise.resolve("line\n")) };
    const spy = spyOn(Runtime, "fromConfig").mockReturnValue(reader as never);
    try {
      const gone = new AbortController();
      expect(await ENGINE.logs(state, 20, { signal: gone.signal })).toBe("line\n");
      expect(await ENGINE.logs(state, 5)).toBe("line\n");
      expect(seen).toEqual([
        [{ service: "omz-tasks", container: "tasks" }, 20, { signal: gone.signal }],
        [{ service: "omz-tasks", container: "tasks" }, 5, {}],
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  // Rust `start_engine` runs inline during `services.restore`.
  // A disconnected client drops `engines::serve` and the health wait with the handler's future.
  test("the engine's start under services.restore stops when the client goes away", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const seen: (AbortSignal | undefined)[] = [];
    let health = 0;
    const engine = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: () => {
        health += 1;
        return new Response("starting", { status: 503 });
      },
    });
    let serve: "hang" | "answer" = "hang";
    const spies = [
      spyOn(engines, "provisionDatabase").mockImplementation((() =>
        Promise.resolve(new engines.EngineDatabase({ name: "omz_tasks", role: "omz_tasks", password: "pw" }))) as never),
      spyOn(engines, "databaseTls").mockImplementation((() => Promise.resolve({ kind: "off" })) as never),
      spyOn(engines, "serverConnection").mockImplementation(
        () => new URL("postgres://omz@localhost:5432/omz?sslmode=disable"),
      ),
      spyOn(services, "ensureSecret").mockImplementation(() => Promise.resolve("kept")),
      // A runtime that runs until its signal fires, as the K3s backend kills kubectl; or one that answers.
      spyOn(engines, "serve").mockImplementation(((
        _runtime: unknown,
        _spec: unknown,
        _policy: unknown,
        options?: { signal?: AbortSignal | undefined },
      ) => {
        seen.push(options?.signal);
        if (serve === "answer") return Promise.resolve(`127.0.0.1:${engine.port}`);
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("killed")));
        });
      }) as never),
    ];
    const state = testState([]);
    await state.attachDb(await temp.connect());
    try {
      const gone = new AbortController();
      const started = ENGINE.start(state, { signal: gone.signal }).then(
        () => null,
        (error: unknown) => error,
      );
      while (seen.length === 0) await Bun.sleep(5);
      gone.abort();
      expect(await started).not.toBeNull();
      expect(seen[0]).toBe(gone.signal);

      // The engine runs; the wait for its health check stops with the request.
      serve = "answer";
      const left = new AbortController();
      const waiting = ENGINE.start(state, { signal: left.signal }).then(
        () => null,
        (error: unknown) => error,
      );
      const checked = (): boolean => health > 0;
      while (!checked()) await Bun.sleep(5);
      const at = performance.now();
      left.abort();
      expect(await waiting).toBe(left.signal.reason);
      expect(performance.now() - at).toBeLessThan(500);
      expect(seen[1]).toBe(left.signal);
    } finally {
      for (const spy of spies) spy.mockRestore();
      void engine.stop(true);
      await state.db().close();
      await temp.drop();
    }
  });

  test("the database root certificate reaches the file the url names", () => {
    const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
    const spec = service({ ...inputs(), databaseCa: new Secret(pem) });
    expect(env(spec, "DATABASE_CA")).toBe(pem);
    expect(
      PRELOAD.startsWith(`const c=process.env.DATABASE_CA;if(c)require("node:fs").writeFileSync("${CA_FILE}",`),
    ).toBe(true);
  });

  test("a side engine is the same engine under its own name and port", () => {
    const ours = service(inputs());
    const side = sideEngine(
      "omz-w-tasks-kaneo",
      17645,
      new Secret("postgres://r:pw@db:5432/side"),
      new Secret("side-auth"),
    );
    expect(side.name).toBe("omz-w-tasks-kaneo");
    const container = side.containers[0];
    if (container === undefined) throw new Error("no container");
    expect(container.name).toBe("w-tasks-kaneo");
    expect(container.readiness).toEqual({ kind: "Http", port: 17645, path: "/api/health" });
    expect(side.ports[0]?.port).toBe(17645);
    for (const [key, value] of [
      ["OMZ_TASKS_PORT", "17645"],
      ["KANEO_INTERNAL_API_URL", "http://127.0.0.1:17645"],
      ["DATABASE_URL", "postgres://r:pw@db:5432/side"],
      ["AUTH_SECRET", "side-auth"],
      ["NOTIFICATION_SECRET_ENCRYPTION_KEY", "side-auth"],
    ] as const) {
      expect(env(side, key), key).toBe(value);
    }
    expect(env(side, "KANEO_CLIENT_URL")).toBe(env(ours, "KANEO_CLIENT_URL"));
    expect(container.args).toEqual(ours.containers[0]?.args ?? []);
    const plain = sideEngine("kaneo", 9, new Secret("db"), new Secret("a"));
    expect(plain.containers[0]?.name).toBe("tasks");
    expect(env(plain, "OMZ_TASKS_HOST")).toBe("0.0.0.0");
  });

  test("k3s binds every address and the shape has no secrets", () => {
    const spec = service(inputs());
    expect(env(spec, "OMZ_TASKS_HOST")).toBe("0.0.0.0");
    const bare = shape();
    expect(bare.name).toBe(spec.name);
    expect(bare.containers[0]?.secretEnv.length).toBe(0);
    expect(bare.containers[0]?.env).toEqual(spec.containers[0]?.env ?? []);
  });

  /** `deploy/k3s/tasks/tasks.yaml` is what the server applies; JSON documents are YAML too. */
  test("the manifests in deploy are what the server applies", () => {
    const path = join(import.meta.dir, "../../../../deploy/k3s/tasks/tasks.yaml");
    const rendered = renderedManifests();
    if (process.env.OMZ_WRITE_MANIFESTS !== undefined) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, rendered);
    }
    let checkedIn = "";
    try {
      checkedIn = readFileSync(path, "utf8");
    } catch {
      checkedIn = "";
    }
    expect(checkedIn === rendered, `${path} is out of date: OMZ_WRITE_MANIFESTS=1 bun test src/modules/tasks/engine.test.ts`).toBe(
      true,
    );
    expect(rendered.includes(images.KANEO), "the pinned image").toBe(true);
    expect(rendered.includes('"hostNetwork": true')).toBe(false);
  });
});
