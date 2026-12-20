import { describe, expect, mock, test } from "bun:test";

import { Hono } from "hono";

import { Actor, type OmzEnv, onError, SETUP_COMPLETE, settings } from "../../core/index.ts";
import type { Setup } from "./machine.ts";
import type { StepId } from "./state.ts";
import { config, fixtureWith, fixtureWithDb, steps, tempdir } from "./testing.ts";

// api.ts creates the admin and turns on Google sign-in through peers.ts. A test here holds one of those calls
// until it lets the call finish or fail; every other caller gets the real function.
const peers = await import("./peers.ts");
const realCreateAdmin = peers.createAdmin;
const realConfigureGoogle = peers.configureGoogle;
let createAdmin: typeof realCreateAdmin | undefined;
let configureGoogle: typeof realConfigureGoogle | undefined;
void mock.module("./peers.ts", () => ({
  ...peers,
  createAdmin: (...args: Parameters<typeof realCreateAdmin>) => (createAdmin ?? realCreateAdmin)(...args),
  configureGoogle: (...args: Parameters<typeof realConfigureGoogle>) =>
    (configureGoogle ?? realConfigureGoogle)(...args),
}));
const { router } = await import("./api.ts");

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const BEFORE_SSO: StepId[] = [
  "images",
  "database",
  "keycloak",
  "vaultwarden",
  "zulip",
  "identity",
  "passwords",
  "chat",
  "domain",
];
const BEFORE_ADMIN: StepId[] = [...BEFORE_SSO, "sso"];
const ADMIN = { name: "Ada Example", email: "ada@example.com", password: "a long password" };
const KEYS = { apiKey: "omz_key", session: "omz_session" };

async function post(setup: Setup, path: string, body: unknown, signal?: AbortSignal): Promise<[number, Json]> {
  const routes = new Hono<OmzEnv>();
  routes.onError(onError);
  routes.use("*", async (c, next) => {
    c.set("actor", Actor.setup());
    await next();
  });
  routes.route("/", router(setup));
  const init: RequestInit = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  if (signal !== undefined) init.signal = signal;
  const response = await routes.request(path, init);
  const text = await response.text();
  return [response.status, text === "" ? null : JSON.parse(text)];
}

function statusOf(setup: Setup, id: StepId): string | undefined {
  return setup.state().steps.find((step) => step.id === id)?.status;
}

/// Waits up to `ms` for `ready`, failing the test when it never holds.
async function until(ready: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/// Starts `path` with a client that goes away while the held call runs, and waits for its 499.
async function dropMidStep(setup: Setup, path: string, body: unknown, calls: () => number): Promise<void> {
  const client = new AbortController();
  const first = post(setup, path, body, client.signal);
  await until(() => calls() === 1, 5000, "the held call");
  client.abort();
  const [gone] = await first;
  expect(gone).toBe(499);
}

// After a closed tab or Ctrl-C, the step runs to its end and settles.
describe("setup api without its client", () => {
  test("an admin step that fails after its client went away is asked for again", async () => {
    const made = await fixtureWithDb(BEFORE_ADMIN);
    if (made === undefined) return;
    const [fx, db] = made;
    const held = Promise.withResolvers<typeof KEYS>();
    let calls = 0;
    createAdmin = () => {
      calls += 1;
      return held.promise;
    };
    try {
      await dropMidStep(fx.setup, "/api/setup/admin", ADMIN, () => calls);
      expect(statusOf(fx.setup, "admin")).toBe("running");

      const settled = fx.setup.woken();
      held.reject(new Error("Keycloak went away"));
      await settled;
      expect(statusOf(fx.setup, "admin")).toBe("failed");
      expect(fx.setup.state().needs).toBe("admin");
      expect(fx.setup.app().mode()).toBe("setup");

      createAdmin = () => Promise.resolve(KEYS);
      const [status, created] = await post(fx.setup, "/api/setup/admin", ADMIN);
      expect([status, created]).toEqual([200, { api_key: KEYS.apiKey, session: KEYS.session }]);
      expect(statusOf(fx.setup, "admin")).toBe("done");
      expect(fx.setup.state().done).toBe(true);
      expect(fx.setup.app().mode()).toBe("ready");
    } finally {
      createAdmin = undefined;
      await fx.cleanup();
      await db.drop();
    }
  }, 30_000);

  test("an admin step that succeeds after its client went away finishes setup", async () => {
    const made = await fixtureWithDb(BEFORE_ADMIN);
    if (made === undefined) return;
    const [fx, db] = made;
    const held = Promise.withResolvers<typeof KEYS>();
    let calls = 0;
    createAdmin = () => {
      calls += 1;
      return held.promise;
    };
    try {
      await dropMidStep(fx.setup, "/api/setup/admin", ADMIN, () => calls);
      expect(statusOf(fx.setup, "admin")).toBe("running");

      const settled = fx.setup.woken();
      held.resolve(KEYS);
      await settled;
      expect(statusOf(fx.setup, "admin")).toBe("done");
      expect(fx.setup.state().done).toBe(true);
      expect(fx.setup.app().mode()).toBe("ready");
      expect(await settings.get(fx.setup.app().db().sql, SETUP_COMPLETE)).toBe(true);
    } finally {
      createAdmin = undefined;
      await fx.cleanup();
      await db.drop();
    }
  }, 30_000);

  test("a sign-in step that fails after its client went away is asked for again", async () => {
    const dir = tempdir();
    const fx = fixtureWith({ steps: steps(BEFORE_SSO), domain: "work.example.com" }, config(dir), dir);
    const held = Promise.withResolvers<void>();
    let calls = 0;
    configureGoogle = () => {
      calls += 1;
      return held.promise;
    };
    try {
      const google = { google: { client_id: "id", client_secret: "secret" } };
      await dropMidStep(fx.setup, "/api/setup/sso", google, () => calls);
      expect(statusOf(fx.setup, "sso")).toBe("running");

      const settled = fx.setup.woken();
      held.reject(new Error("Keycloak went away"));
      await settled;
      expect(statusOf(fx.setup, "sso")).toBe("failed");
      expect(fx.setup.state().needs).toBe("sso");

      const [status, state] = await post(fx.setup, "/api/setup/sso", { google: null });
      expect([status, state.needs]).toEqual([200, "admin"]);
      expect(statusOf(fx.setup, "sso")).toBe("done");
    } finally {
      configureGoogle = undefined;
      await fx.cleanup();
    }
  });
});
