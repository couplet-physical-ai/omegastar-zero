import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { type AppState, Secret } from "../../core/index.ts";
import type { Applied } from "../../lib/runtime/index.ts";
import type { Setup } from "./machine.ts";
import type { ServiceEnv } from "./services.ts";
import { config, fixtureWith, steps, type TempDir, tempdir } from "./testing.ts";

// Setup modules load after testing.ts, as it asks.
const { Dsn } = await import("./database.ts");
const { Secrets } = await import("./serverfile.ts");
const { SetupError } = await import("./error.ts");
const { claim, finish, resetRollout, rollout } = await import("./runtime_api.ts");
const { Bundled, Public } = await import("./services.ts");
const upgrade = await import("./upgrade.ts");

type Calls = import("./upgrade.ts").Calls;
type Service = (typeof Bundled.ALL)[number];

function env(): ServiceEnv {
  return {
    dsn: Dsn.parse("postgres://omz:pw@10.0.0.9:5432/omz"),
    secrets: new Secrets("zkey", "rabbit", "redis", "memc"),
    keycloakAdmin: new Secret("kcpw"),
    vaultToken: new Secret("vwtoken"),
    public: Public.new(undefined, "203.0.113.7", 7443),
    push: [],
  };
}

/// What the stand-in cluster does with each service, and what every call did, in order.
interface Cluster {
  applied: Map<Service, Applied>;
  /// Whether one health check of a kept service answers.
  answers: Map<Service, boolean>;
  /// How the wait for each service ends; a service without an entry is healthy at once.
  waits: Map<Service, Promise<void>>;
  log: string[];
  told: string[];
}

function cluster(): Cluster {
  return { applied: new Map(), answers: new Map(), waits: new Map(), log: [], told: [] };
}

function calls(made: Cluster, overrides: Partial<Calls> = {}): Calls {
  return {
    env: () => Promise.resolve(env()),
    start: (_config, service) => {
      made.log.push(`start ${service.id()}`);
      return Promise.resolve(made.applied.get(service) ?? "Created");
    },
    answers: (_http, _config, service) => {
      made.log.push(`answers ${service.id()}`);
      return Promise.resolve(made.answers.get(service) ?? false);
    },
    waitHealthy: async (_http, _config, service) => {
      made.log.push(`wait ${service.id()}`);
      await (made.waits.get(service) ?? Promise.resolve());
      made.log.push(`healthy ${service.id()}`);
    },
    identityBootstrap: () => {
      made.log.push("identity");
      return Promise.resolve();
    },
    followPublicUrl: () => {
      made.log.push("public url");
      return Promise.resolve();
    },
    zulipStarted: () => {
      made.log.push("zulip started");
      return Promise.resolve();
    },
    tellAdmins: (_app: AppState, title: string) => {
      made.told.push(title);
      return Promise.resolve();
    },
    ...overrides,
  };
}

/// Waits, a few seconds at most, until `done` holds.
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !done(); i++) await Bun.sleep(10);
  expect(done()).toBe(true);
}

const dirs: TempDir[] = [];

function setup(): Setup {
  const dir = tempdir();
  dirs.push(dir);
  return fixtureWith({ steps: steps([]), domain: undefined }, config(dir), dir).setup;
}

beforeEach(() => resetRollout());
afterEach(() => {
  for (const dir of dirs.splice(0)) dir.cleanup();
});

describe("upgrade", () => {
  test("sign-in is brought up to date once Keycloak is healthy, while Zulip never becomes healthy", async () => {
    const made = cluster();
    made.applied.set(Bundled.Vaultwarden, "Kept");
    made.answers.set(Bundled.Vaultwarden, true);
    made.applied.set(Bundled.Zulip, "Kept");
    const zulip = Promise.withResolvers<void>();
    made.waits.set(Bundled.Zulip, zulip.promise);
    const running = upgrade.run(setup(), { calls: calls(made), attempts: 1, retryAfterMs: 0 });

    await until(() => made.log.includes("public url"));
    expect(made.log.indexOf("healthy keycloak")).toBeLessThan(made.log.indexOf("identity"));
    expect(made.log.indexOf("identity")).toBeLessThan(made.log.indexOf("public url"));
    expect(made.log).not.toContain("healthy zulip");
    // Vaultwarden was kept and answered its one health check: no rollout wait.
    expect(made.log).toContain("answers vaultwarden");
    expect(made.log).not.toContain("wait vaultwarden");
    // Zulip was kept but did not answer, so it is waited for.
    expect(made.log).toContain("wait zulip");
    expect(rollout().status).toBe("running");

    zulip.reject(new SetupError({ kind: "Unhealthy", service: "Zulip", seconds: 900, logs: "" }));
    await running;
    expect(rollout().status).toBe("failed");
    expect(made.log).not.toContain("zulip started");
    expect(made.told).toHaveLength(1);
  });

  test("a replaced Zulip resets its search path once it is healthy", async () => {
    const made = cluster();
    await upgrade.reconcile(setup(), { calls: calls(made) });
    expect(made.log.filter((line) => line.startsWith("start"))).toHaveLength(3);
    expect(made.log.indexOf("healthy zulip")).toBeLessThan(made.log.indexOf("zulip started"));
    expect(made.log).not.toContain("identity");
  });

  test("a failed attempt frees the rollout turn until the next one, and success tells nobody", async () => {
    const made = cluster();
    let attempt = 0;
    const flaky = calls(made, {
      start: (_config, service) => {
        if (service === Bundled.Zulip) attempt += 1;
        if (service === Bundled.Zulip && attempt === 1) {
          return Promise.reject(new SetupError({ kind: "Unhealthy", service: "Zulip", seconds: 900, logs: "" }));
        }
        return Promise.resolve("Created" as const);
      },
    });
    const running = upgrade.run(setup(), { calls: flaky, attempts: 3, retryAfterMs: 300 });
    await until(() => rollout().status === "failed");
    // An admin's restart runs at once instead of waiting for the attempts to end.
    expect(claim("restart zulip")).toBe("Now");
    expect(rollout()).toMatchObject({ status: "running", action: "restart zulip" });
    // The next attempt waits for that restart to end.
    await until(() => rollout().queued.includes("start"));
    expect(rollout()).toMatchObject({ status: "running", action: "restart zulip", queued: ["start"] });
    finish(undefined);
    await running;
    expect(attempt).toBe(2);
    expect(rollout()).toMatchObject({ status: "done", action: "start" });
    expect(made.told).toHaveLength(0);
  });
});
