// axum dropped a handler's future, and every request to a host it was waiting on, when the client went away.
// Each handler that reads a host stops its reads when its request's signal aborts.

import { afterAll, beforeAll, describe, test } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";

import { z } from "zod";

import { Actor, type AppState, fromValue, type OmzEnv, onError, parseJson, uuidFromU128 } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import type { Fast } from "./collect.ts";
import type { NodeStatus as RawStatus } from "./pve.ts";
import { installMocks } from "./test-mocks.ts";

await installMocks();
const { encrypt } = await import("./crypto.ts");
const { codeHash } = await import("./enroll.ts");
const { spec } = await import("./index.ts");
const { live } = await import("./live.ts");
const pve = await import("./pve.ts");
const store = await import("./store.ts");

const SECRET = "4c1b3f55-8d0e-4c2a-9a51-2f6a3c1d9e70";
const scratch = mkdtempSync(join(tmpdir(), "omz-proxmox-cancel-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function fixture(name: string): string {
  return readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
}

function data<S extends z.ZodType>(name: string, schema: S): z.output<S> {
  return fromValue(schema, (parseJson(fixture(name)) as { data: unknown }).data);
}

function labPoll(): Fast {
  return {
    resources: data("cluster_resources.json", z.array(pve.ResourceSchema)),
    members: data("cluster_status.json", z.array(pve.MemberSchema)),
    statuses: new Map<string, RawStatus>([["pve-1", data("node_status.json", pve.NodeStatusSchema)]]),
  };
}

/** A host that takes every request and never answers, and tells which ones it saw and which its client dropped. */
interface Hanging {
  url: string;
  fingerprint: string;
  /** Resolves once a request for a path matching `path` arrives, then once its client drops it. */
  watch(path: RegExp): { arrived: Promise<void>; dropped: Promise<void> };
  stop(): void;
}

function hanging(): Hanging {
  const dir = mkdtempSync(join(scratch, "cert-"));
  const made = Bun.spawnSync(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      join(dir, "key.pem"),
      "-out",
      join(dir, "cert.pem"),
      "-subj",
      "/CN=pve-1",
      "-addext",
      "subjectAltName=DNS:pve-1",
      "-days",
      "2",
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 30_000 },
  );
  if (made.exitCode !== 0) throw new Error(`openssl failed: ${made.stderr.toString()}`);
  const cert = readFileSync(join(dir, "cert.pem"), "utf8");
  const key = readFileSync(join(dir, "key.pem"), "utf8");
  const watchers: { path: RegExp; arrive: () => void; drop: () => void }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert, key },
    fetch(request) {
      const path = new URL(request.url).pathname;
      for (const watcher of watchers.filter((w) => w.path.test(path))) {
        watcher.arrive();
        request.signal.addEventListener("abort", watcher.drop, { once: true });
      }
      return new Promise<Response>(() => undefined);
    },
  });
  return {
    url: `https://127.0.0.1:${server.port}/`,
    fingerprint: createHash("sha256").update(new X509Certificate(cert).raw).digest("hex"),
    watch(path) {
      let arrive!: () => void;
      let drop!: () => void;
      const arrived = new Promise<void>((resolve) => {
        arrive = resolve;
      });
      const dropped = new Promise<void>((resolve) => {
        drop = resolve;
      });
      watchers.push({ path, arrive, drop });
      return { arrived, dropped };
    },
    stop: () => void server.stop(true),
  };
}

function admin(): Actor {
  return Actor.user({ id: uuidFromU128(42n), email: "ada@example.test", roles: ["proxmox:admin", "proxmox:read"] });
}

function router(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.use("*", async (c, next) => {
    c.set("actor", admin());
    await next();
  });
  app.route("/", spec().routes(state));
  return app;
}

/** Bounds a wait the test expects to end at once. */
function soon(what: string, done: Promise<void>, ms = 5_000): Promise<void> {
  return Promise.race([
    done,
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error(`${what} did not happen`)), ms)),
  ]);
}

describe("a client that goes away", () => {
  let host: Hanging;
  let db: TempDb | null = null;
  let state: AppState;
  let hostId = "";

  beforeAll(async () => {
    host = hanging();
    db = await TempDb.create();
    if (db === null) return;
    state = testState([spec()]);
    await state.attachDb(await db.connect());
    const sql = state.db().sql;
    const saved = await store.saveHost(sql, {
      name: "omzlab",
      url: host.url,
      cluster: "omzlab",
      token_id: "omz@pve!omz",
      token_secret: await encrypt(sql, new TextEncoder().encode(SECRET)),
      fingerprint: host.fingerprint,
      endpoints: [],
      nodes: ["pve-1", "pve-2"],
      added_by: null,
    });
    hostId = saved.id;
    const shared = live(state);
    shared.retain(await store.hosts(sql));
    shared.applyFast(hostId, { kind: "Ok", fast: labPoll() }, "2026-12-16T18:05:00Z");
  });

  afterAll(async () => {
    host.stop();
    if (db !== null) {
      await state.db().close();
      await db.drop();
    }
  });

  /** Sends `uri`, waits until the host holds the read at `path`, then goes away. */
  async function goAway(method: string, uri: string, path: RegExp, body?: unknown): Promise<void> {
    const seen = host.watch(path);
    const client = new AbortController();
    const headers: Record<string, string> = { host: "203.0.113.7:7443" };
    if (body !== undefined) headers["content-type"] = "application/json";
    const answered = Promise.resolve(
      router(state).request(`http://203.0.113.7:7443${uri}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: client.signal,
      }),
    ).then(
      () => undefined,
      () => undefined,
    );
    await soon(`a read for ${uri}`, seen.arrived);
    client.abort();
    // The host sees the read dropped at once, not after its own timeout, and the handler ends.
    await soon(`the read for ${uri} dropped`, seen.dropped);
    await soon(`the answer to ${uri}`, answered);
  }

  test("history stops its read", async () => {
    if (db === null) return;
    await goAway("GET", "/api/v1/proxmox/history?target=node:omzlab/pve-1", /\/nodes\/pve-1\/rrddata$/);
  });

  test("task lists stop their reads, on a node and across hosts", async () => {
    if (db === null) return;
    await goAway("GET", "/api/v1/proxmox/tasks?node=omzlab/pve-1", /\/nodes\/pve-1\/tasks$/);
    await goAway("GET", "/api/v1/proxmox/tasks", /\/cluster\/tasks$/);
  });

  test("a task log stops its read", async () => {
    if (db === null) return;
    const upid = "UPID:pve-1:0000:0000:00000000:vzdump::root@pam:";
    await goAway(
      "GET",
      `/api/v1/proxmox/tasks/${encodeURIComponent("omzlab/pve-1")}/${encodeURIComponent(upid)}/log`,
      /\/tasks\/.*\/log$/,
    );
  });

  test("the journal stops its reads, on a node and across hosts", async () => {
    if (db === null) return;
    await goAway("GET", "/api/v1/proxmox/journal?node=omzlab/pve-1", /\/nodes\/pve-1\/journal$/);
    await goAway("GET", "/api/v1/proxmox/journal", /\/cluster\/log$/);
  });

  test("a host test stops its reads", async () => {
    if (db === null) return;
    await goAway("POST", `/api/v1/proxmox/hosts/${hostId}/test`, /\/version$/);
  });

  test("adding a host stops its checks", async () => {
    if (db === null) return;
    const body = { url: host.url, token_id: "omz@pve!omz", token_secret: SECRET, fingerprint: host.fingerprint };
    await goAway("POST", "/api/v1/proxmox/hosts", /\/cluster\/status$/, body);
  });

  test("an enrolling node's checks stop", async () => {
    if (db === null) return;
    const code = "ABCDE-FGHJK";
    await store.insertCode(state.db().sql, codeHash(code), null, "2999-01-01T00:00:00Z");
    const body = {
      code,
      url: host.url,
      token_id: "omz@pve!omz",
      token_secret: SECRET,
      fingerprint: host.fingerprint,
      node: "pve-1",
      cluster: "omzlab",
    };
    await goAway("POST", "/api/v1/proxmox/enroll", /\/version$/, body);
  });
});
