// What the CRM keeps between requests, and what it never keeps.
// The engine's connection (the decrypted API key) and its last health check are kept for a few seconds.
// Concurrent callers share one read of the key and one health check.
// The install state, the module gate and the caller's permissions are read on every request.
// So a remove, a purge, a disabled module, a lost permission or a key without CRM scopes count from the next request.
// The server runs its real router on the stand-ins of `stand-in.ts` and the stand-in Twenty of `fake-twenty.ts`.

import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { Hono } from "hono";

import { Actor, type AppState, type Authenticator, Config, type OmzEnv } from "../../core/index.ts";
import { testState } from "../../core/testing.ts";
import { router } from "../../server/index.ts";
import { putSecret, spec as servicesSpec } from "../services/index.ts";
import { API_KEY } from "./bootstrap.ts";
import { FakeTwenty } from "./fake-twenty.ts";
import { spec as crmSpec } from "./index.ts";
import * as here from "./install.ts";
import { ENGINE_SETTING, KEEP_MS } from "./install.ts";
import { setCrmProvider } from "./provider.ts";
import { gate, StandIn } from "./stand-in.ts";

const ADA = "0193f1a2-0000-7000-8000-0000000000ad";
const KEY_SLOT = `crm/${API_KEY}`;

/** The same code as a second OMZ process. */
let other: typeof here;

beforeAll(async () => {
  other = (await import(`./install.ts?${"cache"}`)) as typeof here;
});

/** Who calls: a person with these roles, or an API key with these scopes when `scopes` is set. */
let roles: string[] = [];
let scopes: string[] | null = null;

// Read on every request, as the server's own authenticator is: nothing here keeps who may do what.
const authenticate: Authenticator = (_state, headers) => {
  if (headers.get("x-as") === null) return Promise.resolve(Actor.anonymous());
  if (scopes !== null) return Promise.resolve(Actor.apiKey({ key_id: ADA, owner: ADA, scopes }));
  return Promise.resolve(Actor.user({ id: ADA, email: "ada@example.com", roles }));
};

let state: AppState;
let twenty: FakeTwenty;
let world: StandIn;
let app: Hono<OmzEnv>;

beforeEach(async () => {
  roles = ["crm:read", "crm:write", "crm:admin"];
  scopes = null;
  state = testState([servicesSpec(), crmSpec()], { config: Config.default(), authenticator: authenticate });
  state.setMode("ready");
  twenty = new FakeTwenty();
  const addr = twenty.start();
  world = new StandIn(state, () => addr);
  world.attach();
  setCrmProvider(here.provider(state));
  app = router(state);
  await here.install(state);
  expect((await idle()).phase).toBe("installed");
  twenty.healthChecks = 0;
  world.secretReads.clear();
  world.settingReads.clear();
});

afterEach(async () => {
  twenty.healthGate = null;
  await idle();
  world.detach();
  setCrmProvider({ state: () => Promise.resolve("off"), engine: () => Promise.resolve(null) });
  await twenty.stop();
});

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (await check()) return;
    await Bun.sleep(2);
  }
  throw new Error(`never happened: ${what}`);
}

async function idle(): Promise<here.InstallState> {
  await until(() => !here.busy() && !other.busy() && world.holder === null, "both processes idle");
  return await here.load(state);
}

interface Answer {
  status: number;
  body: { state?: string; items?: unknown[]; error?: { code?: string } } | null;
}

async function call(method: string, path: string, body?: unknown): Promise<Answer> {
  const headers: Record<string, string> = { "x-as": "ada" };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await app.request(`/api/v1/crm/${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : (JSON.parse(text) as Answer["body"]) };
}

const list = (): Promise<Answer> => call("GET", "companies");
const status = async (): Promise<string | undefined> => (await call("GET", "status")).body?.state;
const code = (answer: Answer): [number, string | undefined] => [answer.status, answer.body?.error?.code];

describe("kept between requests: the engine's connection and health", () => {
  test("concurrent status calls make one health check and one read of the API key; each reads the install state", async () => {
    const answers = await Promise.all(Array.from({ length: 10 }, () => status()));
    expect(answers).toEqual(Array.from({ length: 10 }, () => "ready"));
    expect(twenty.healthChecks).toBe(1);
    expect(world.secretReads.get(KEY_SLOT)).toBe(1);
    expect(world.settingReads.get(ENGINE_SETTING)).toBe(10);
  });

  test("concurrent requests share one read of the API key until it is a few seconds old", async () => {
    const answers = await Promise.all(Array.from({ length: 10 }, () => list()));
    expect(answers.map((one) => one.status)).toEqual(Array.from({ length: 10 }, () => 200));
    expect(world.secretReads.get(KEY_SLOT)).toBe(1);
    expect(world.settingReads.get(ENGINE_SETTING)).toBe(10);
    expect((await list()).status).toBe(200);
    expect(world.secretReads.get(KEY_SLOT)).toBe(1);
    const later = Date.now() + KEEP_MS;
    const clock = spyOn(Date, "now").mockImplementation(() => later);
    try {
      expect((await list()).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
    expect(world.secretReads.get(KEY_SLOT)).toBe(2);
  });

  test("an older health check answers at once while one new check runs, and the new answer follows", async () => {
    expect(await status()).toBe("ready");
    expect(twenty.healthChecks).toBe(1);
    const slow = gate();
    twenty.healthGate = slow.promise;
    twenty.healthy = false;
    let now = Date.now() + KEEP_MS;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      // The check hangs, yet every caller answers at once with the last state.
      const answers = await Promise.all(Array.from({ length: 5 }, () => status()));
      expect(answers).toEqual(Array.from({ length: 5 }, () => "ready"));
      await until(() => twenty.healthChecks === 2, "the new check reaches the engine");
      // While it runs, more callers share it.
      expect(await Promise.all([status(), status(), status()])).toEqual(["ready", "ready", "ready"]);
      expect(twenty.healthChecks).toBe(2);
      slow.open();
      await until(async () => (await status()) === "unreachable", "the new check's answer");
      expect(twenty.healthChecks).toBe(2);
      now += KEEP_MS - 1;
      expect(await status()).toBe("unreachable");
      expect(twenty.healthChecks).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  test("a new API key, stored by another process's pass, is used from the very next request", async () => {
    expect((await list()).status).toBe(200);
    const old = [...twenty.tokens];
    twenty.tokens.clear();
    twenty.tokens.add("key-from-the-other-process");
    await putSecret(state, "crm", API_KEY, "key-from-the-other-process");
    world.kept.set(ENGINE_SETTING, { ...(world.kept.get(ENGINE_SETTING) as object), key_id: "another-key-id" });
    expect((await list()).status).toBe(200);
    expect(world.secretReads.get(KEY_SLOT)).toBe(2);
    expect(old).not.toContain("key-from-the-other-process");
  });

  test("an engine that stops answering gives 503 crm_unavailable, though its connection is kept", async () => {
    expect((await list()).status).toBe(200);
    await twenty.stop();
    expect(code(await list())).toEqual([503, "crm_unavailable"]);
  });
});

describe("never kept: what decides access counts from the very next request", () => {
  test("after crm.admin_remove the next request answers 503 crm_unavailable and the status is off", async () => {
    expect((await list()).status).toBe(200);
    expect(await status()).toBe("ready");
    expect(await call("POST", "admin/remove")).toEqual({ status: 200, body: { state: "off" } });
    expect(code(await list())).toEqual([503, "crm_unavailable"]);
    expect(await status()).toBe("off");
  });

  test("after crm.admin_purge the next request answers 503 crm_unavailable and the status is off", async () => {
    expect((await list()).status).toBe(200);
    expect(await status()).toBe("ready");
    expect(await call("POST", "admin/purge", { confirm: "crm" })).toEqual({ status: 200, body: { state: "off" } });
    expect(code(await list())).toEqual([503, "crm_unavailable"]);
    expect(await status()).toBe("off");
  });

  test("a remove in another process shows here on the very next request, though this process kept the engine", async () => {
    expect((await list()).status).toBe(200);
    expect(await status()).toBe("ready");
    await other.remove(state);
    expect(code(await list())).toEqual([503, "crm_unavailable"]);
    expect(await status()).toBe("off");
  });

  test("a disabled module refuses the very next request", async () => {
    expect((await list()).status).toBe(200);
    state.module("crm")?.setStateInMemory("disabled");
    expect(code(await list())).toEqual([404, "module_disabled"]);
    expect(code(await call("GET", "status"))).toEqual([404, "module_disabled"]);
    state.module("crm")?.setStateInMemory("enabled");
    expect((await list()).status).toBe(200);
  });

  test("a person who loses crm:read is refused on the very next request", async () => {
    expect((await list()).status).toBe(200);
    expect(await status()).toBe("ready");
    roles = ["people:read"];
    expect(code(await list())).toEqual([403, "forbidden"]);
    expect(code(await call("GET", "status"))).toEqual([403, "forbidden"]);
    roles = ["crm:read"];
    expect((await list()).status).toBe(200);
    expect(code(await call("POST", "admin/remove"))).toEqual([403, "forbidden"]);
  });

  test("an API key without CRM scopes is refused on the next request", async () => {
    scopes = ["crm:read"];
    expect((await list()).status).toBe(200);
    scopes = ["people:read"];
    expect(code(await list())).toEqual([403, "forbidden"]);
    expect(code(await call("GET", "status"))).toEqual([403, "forbidden"]);
  });
});
