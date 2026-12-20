// The CRM engine's lifecycle when changes meet.
// Two OMZ processes share one database, as during a server update.
// A remove or a purge comes during an install, an install during a remove.
// Installs repeat, a failed install waits, a purge and a restore run.
// Everything outside the install code is an in-memory stand-in (`stand-in.ts`), the lock on the database included.
// The second process is a second instance of `install.ts`.

import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";

import { type AppState, emptyOpenApi, type ModuleSpec, OmzError } from "../../core/index.ts";
import { testState } from "../../core/testing.ts";
import { spec as servicesSpec } from "../services/index.ts";
import { adminRoutes } from "./admin.ts";
import { ADMIN_EMAIL, ADMIN_PASSWORD, API_KEY } from "./bootstrap.ts";
import { FakeTwenty } from "./fake-twenty.ts";
import * as here from "./install.ts";
import { APP_SECRET, DATA_VOLUME, ENCRYPTION_KEY, ENGINE_SETTING, type InstallState, RETRY_MINUTES, SERVICE, stateDefault } from "./install.ts";
import { gate, StandIn } from "./stand-in.ts";

/** The same code as a second OMZ process: its own changes in flight, the same database and cluster. */
let other: typeof here;

beforeAll(async () => {
  other = (await import(`./install.ts?${"other"}`)) as typeof here;
});

function crmSpec(): ModuleSpec {
  return { id: "crm", name: "CRM", defaultEnabled: true, migrations: null, routes: adminRoutes, openapi: emptyOpenApi };
}

let state: AppState;
let twenty: FakeTwenty;
let world: StandIn;

beforeEach(() => {
  state = testState([servicesSpec(), crmSpec()]);
  state.setMode("ready");
  twenty = new FakeTwenty();
  const addr = twenty.start();
  world = new StandIn(state, () => addr);
  world.attach();
});

afterEach(async () => {
  world.serveGate?.open();
  world.removeGate?.open();
  await idle();
  world.detach();
  await twenty.stop();
});

/** Waits until `check` holds; the work it waits for runs in the background. */
async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (await check()) return;
    await Bun.sleep(2);
  }
  throw new Error(`never happened: ${what}`);
}

/** Waits until neither process changes the CRM, and answers the state then. */
async function idle(): Promise<InstallState> {
  await until(() => !here.busy() && !other.busy() && world.holder === null, "both processes idle");
  return await here.load(state);
}

/** What a rejected call answers: its HTTP status and error code. */
async function refusal(work: Promise<unknown>): Promise<{ status: number; code: string | undefined }> {
  try {
    await work;
  } catch (error) {
    if (error instanceof OmzError) return { status: error.status(), code: error.body().error.code };
    throw error;
  }
  throw new Error("it did not fail");
}

/** How many times Twenty was asked `op`. */
function asked(op: string): number {
  return twenty.ops().filter((one) => one === op).length;
}

/** When the stored state says the pass tries again, in milliseconds. */
async function retryAt(): Promise<number> {
  return Date.parse((await here.load(state)).retry_at ?? "");
}

async function installed(): Promise<InstallState> {
  await here.install(state);
  const done = await idle();
  expect(done.phase).toBe("installed");
  return done;
}

describe("two OMZ processes on one database, as during a server update", () => {
  test("an install in each at once makes one workspace and one API key", async () => {
    world.serveGate = gate();
    const answers = await Promise.all([here.install(state), other.install(state)]);
    await until(() => world.served.length === 1, "the first install reaches the pod");
    // The one that got the lock answers installing; the other started nothing and answered the state as it was.
    expect(world.locks).toBe(1);
    expect(answers.map((one) => one.phase)).toContain("installing");
    expect((await here.install(state)).phase).toBe("installing");
    expect((await other.install(state)).phase).toBe("installing");
    world.serveGate.open();
    const done = await idle();
    expect(done.phase).toBe("installed");
    expect(world.served.length).toBe(1);
    expect(world.locks).toBe(1);
    expect(asked("signUp")).toBe(1);
    expect(asked("signUpInNewWorkspace")).toBe(1);
    expect(twenty.keys.size).toBe(1);
  });

  test("a pass in each at once on an engine that lost its key makes one new key", async () => {
    await installed();
    const keys = twenty.keys.size;
    const serves = world.served.length;
    twenty.tokens.clear();
    world.serveGate = gate();
    const passes = Promise.all([here.tick(state), other.tick(state)]);
    await until(() => world.served.length === serves + 1, "one pass reaches the pod");
    world.serveGate.open();
    await passes;
    await idle();
    expect(world.served.length).toBe(serves + 1);
    expect(twenty.keys.size).toBe(keys + 1);
    const key = await here.load(state);
    expect(key.phase).toBe("installed");
    expect(asked("signUpInNewWorkspace")).toBe(1);
  });

  test("the new process's pass leaves the old process's install alone: no failure, no second start", async () => {
    world.serveGate = gate();
    await here.install(state);
    await until(() => world.served.length === 1, "the install reaches the pod");
    await other.tick(state);
    const during = await other.load(state);
    expect(during.phase).toBe("installing");
    expect(during.attempts).toBe(0);
    expect(world.served.length).toBe(1);
    world.serveGate.open();
    expect((await idle()).phase).toBe("installed");
    expect(twenty.keys.size).toBe(1);
  });

  test("an install the server stopped during goes on with the next pass, in either process", async () => {
    world.kept.set(ENGINE_SETTING, { ...stateDefault(), phase: "installing", step: "starting the CRM engine" });
    await other.tick(state);
    const done = await idle();
    expect(done.phase).toBe("installed");
    expect(done.attempts).toBe(0);
    expect(done.error).toBeNull();
    expect(world.served.length).toBe(1);
    expect(twenty.keys.size).toBe(1);
  });

  test("a remove while the other process installs answers 409 crm_busy and changes nothing", async () => {
    world.serveGate = gate();
    await here.install(state);
    await until(() => world.served.length === 1, "the install reaches the pod");
    expect(await refusal(other.remove(state))).toEqual({ status: 409, code: "crm_busy" });
    expect(await refusal(other.purge(state))).toEqual({ status: 409, code: "crm_busy" });
    expect(world.removeAsked).toBe(0);
    world.serveGate.open();
    expect((await idle()).phase).toBe("installed");
    expect((await other.remove(state)).phase).toBe("absent");
    expect(world.removed).toEqual([SERVICE]);
  });
});

describe("remove and install, in any order", () => {
  test("a remove during an install stops it and removes the pod; nothing stays installing", async () => {
    world.serveGate = gate();
    expect((await here.install(state)).phase).toBe("installing");
    await until(() => world.served.length === 1, "the install reaches the pod");
    expect((await here.remove(state)).phase).toBe("absent");
    expect(world.removed).toEqual([SERVICE]);
    const after = await idle();
    expect(after).toEqual(stateDefault());
    expect(twenty.keys.size).toBe(0);
    // Off means off: a pass starts nothing.
    await here.tick(state);
    await other.tick(state);
    expect(world.served.length).toBe(1);
    world.serveGate = null;
    expect((await installed()).attempts).toBe(0);
    expect(twenty.keys.size).toBe(1);
  });

  test("an install during a remove starts nothing and answers the state; then the CRM is off and installs again", async () => {
    await installed();
    const serves = world.served.length;
    const locks = world.locks;
    world.removeGate = gate();
    const removing = here.remove(state);
    await until(() => world.removeAsked === 1, "the remove reaches the runtime");
    expect((await here.install(state)).phase).toBe("installed");
    expect((await other.install(state)).phase).toBe("installed");
    await here.tick(state);
    await other.tick(state);
    expect(world.served.length).toBe(serves);
    expect(world.locks).toBe(locks + 1);
    world.removeGate.open();
    expect((await removing).phase).toBe("absent");
    expect(await idle()).toEqual(stateDefault());
    expect(world.removed).toEqual([SERVICE]);
    await installed();
    expect(world.served.length).toBe(serves + 1);
  });

  test("a remove during a remove answers 409 crm_busy, in this process and the other one", async () => {
    await installed();
    world.removeGate = gate();
    const removing = here.remove(state);
    await until(() => world.removeAsked === 1, "the remove reaches the runtime");
    expect(await refusal(here.remove(state))).toEqual({ status: 409, code: "crm_busy" });
    expect(await refusal(other.remove(state))).toEqual({ status: 409, code: "crm_busy" });
    expect(await refusal(here.purge(state))).toEqual({ status: 409, code: "crm_busy" });
    world.removeGate.open();
    expect((await removing).phase).toBe("absent");
    expect(world.removeAsked).toBe(1);
  });

  test("install, remove, install, install: one workspace and one API key all along", async () => {
    await installed();
    const key = await world.secrets();
    expect(key).toContain(API_KEY);
    expect((await here.remove(state)).phase).toBe("absent");
    await installed();
    await installed();
    expect(world.removed).toEqual([SERVICE]);
    expect(world.served.length).toBe(3);
    expect(asked("signUp")).toBe(1);
    expect(asked("signUpInNewWorkspace")).toBe(1);
    expect(asked("createApiKey")).toBe(1);
    expect(twenty.keys.size).toBe(1);
    expect(await idle()).toMatchObject({ phase: "installed", attempts: 0, retry_at: null, error: null });
  });

  test("a remove the runtime refuses changes nothing; the install it stopped goes on with the next pass", async () => {
    world.serveGate = gate();
    await here.install(state);
    await until(() => world.served.length === 1, "the install reaches the pod");
    world.removeError = new Error("the cluster refused");
    expect(await refusal(here.remove(state))).toEqual({ status: 503, code: "crm_unavailable" });
    expect((await idle()).phase).toBe("installing");
    world.removeError = null;
    world.serveGate = null;
    await here.tick(state);
    expect((await idle()).phase).toBe("installed");
    expect(twenty.keys.size).toBe(1);
  });
});

describe("a failed install", () => {
  test("waits 1, 2, 5 and then 10 minutes between tries", () => {
    expect(RETRY_MINUTES).toEqual([1, 2, 5, 10]);
    expect([1, 2, 3, 4, 5, 9].map((n) => here.retryDelayMs(n) / 60_000)).toEqual([1, 2, 5, 10, 10, 10]);
  });

  test("is tried again by the pass after each wait, keeps its last error readable, and logs only the first failure and a new error", async () => {
    let clock = Date.parse("2026-01-05T09:00:00.000Z");
    const minute = 60_000;
    const lines: string[] = [];
    const spies = [
      spyOn(Date, "now").mockImplementation(() => clock),
      spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
        lines.push(stripVTControlCharacters(String(chunk)));
        return true;
      }) as never),
    ];
    const warnings = (): number => lines.filter((line) => line.includes(" WARN omz_crm::install: ")).length;
    try {
      twenty.failOn = "signUp";
      await here.install(state);
      const first = await idle();
      expect(first).toMatchObject({ phase: "failed", attempts: 1 });
      expect(first.error).not.toBeNull();
      expect(await retryAt()).toBe(clock + minute);
      expect(warnings()).toBe(1);

      // Before the wait is over a pass does nothing.
      clock += minute - 1;
      await here.tick(state);
      expect(world.served.length).toBe(1);

      // The same error again: kept, not logged again.
      clock += 1;
      await here.tick(state);
      const second = await here.load(state);
      expect(second).toMatchObject({ phase: "failed", attempts: 2, error: first.error });
      expect(await retryAt()).toBe(clock + 2 * minute);
      expect(world.served.length).toBe(2);
      expect(warnings()).toBe(1);

      // A new error is logged.
      twenty.failOn = "getApiKeyRoles";
      clock += 2 * minute;
      await here.tick(state);
      const third = await here.load(state);
      expect(third).toMatchObject({ phase: "failed", attempts: 3 });
      expect(third.error).not.toBe(first.error);
      expect(await retryAt()).toBe(clock + 5 * minute);
      expect(warnings()).toBe(2);

      clock += 5 * minute;
      await here.tick(state);
      expect(await retryAt()).toBe(clock + 10 * minute);
      clock += 10 * minute;
      await here.tick(state);
      expect(await here.load(state)).toMatchObject({ attempts: 5, error: third.error });
      expect(await retryAt()).toBe(clock + 10 * minute);
      expect(world.served.length).toBe(5);
      expect(warnings()).toBe(2);

      // An admin's install tries again at once; the last error stays readable while it runs.
      twenty.failOn = null;
      clock += minute;
      const running = await here.install(state);
      expect(running).toMatchObject({ phase: "installing", attempts: 5, error: third.error, retry_at: null });
      expect(await idle()).toMatchObject({ phase: "installed", attempts: 0, error: null, retry_at: null });
      expect(world.served.length).toBe(6);
      expect(twenty.keys.size).toBe(1);
      expect(warnings()).toBe(2);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("the purge", () => {
  test("removes the pod, the volume, the database and every secret of the module; the state reads off", async () => {
    await installed();
    expect(world.secrets()).toEqual([ADMIN_EMAIL, ADMIN_PASSWORD, API_KEY, APP_SECRET, "DATABASE_PASSWORD", ENCRYPTION_KEY].toSorted());
    world.sealed.set("drive/KEEP", "another module's secret");
    expect(await here.purge(state)).toEqual(stateDefault());
    expect(world.removed).toEqual([SERVICE]);
    expect(world.removedVolumes).toEqual([[DATA_VOLUME]]);
    expect(world.dropped).toEqual(["crm"]);
    expect(world.secrets()).toEqual([]);
    expect(world.secrets("drive")).toEqual(["KEEP"]);
    expect(await idle()).toEqual(stateDefault());
    // Off means off: a pass starts nothing.
    await here.tick(state);
    expect(world.served.length).toBe(1);
  });

  test("a new install after it starts empty: a new workspace and a new key", async () => {
    await installed();
    await here.purge(state);
    // The engine's database went with the purge: Twenty knows nobody.
    twenty.users.clear();
    twenty.workspace = null;
    twenty.tokens.clear();
    twenty.keys.clear();
    await installed();
    expect(asked("signUp")).toBe(2);
    expect(asked("signUpInNewWorkspace")).toBe(2);
    expect(twenty.keys.size).toBe(1);
    expect(world.secrets()).toContain(API_KEY);
  });

  test("a purge during an install stops it first", async () => {
    world.serveGate = gate();
    await here.install(state);
    await until(() => world.served.length === 1, "the install reaches the pod");
    expect(await here.purge(state)).toEqual(stateDefault());
    expect(await idle()).toEqual(stateDefault());
    expect(world.dropped).toEqual(["crm"]);
    expect(world.secrets()).toEqual([]);
    expect(twenty.keys.size).toBe(0);
  });

  test("a purge that stopped halfway finishes when run again", async () => {
    await installed();
    world.dropError = OmzError.domain(409, "engine_database_foreign", "the database belongs to another role", "Drop it yourself.");
    expect(await refusal(here.purge(state))).toEqual({ status: 409, code: "engine_database_foreign" });
    // The pod is gone, so the CRM reads off; its data waits for the next purge.
    expect(await idle()).toEqual(stateDefault());
    expect(world.secrets()).toContain(API_KEY);
    world.dropError = null;
    expect(await here.purge(state)).toEqual(stateDefault());
    expect(world.dropped).toEqual(["crm"]);
    expect(world.secrets()).toEqual([]);
    expect(world.removed).toEqual([SERVICE, SERVICE]);
  });
});

describe("a restore of the engine's database", () => {
  test("holds the CRM from stop to start, so no pass starts the engine while it runs", async () => {
    await installed();
    const serves = world.served.length;
    await here.ENGINE.stop(state);
    expect(world.stopped).toEqual([SERVICE]);
    await here.tick(state);
    await other.tick(state);
    expect(world.served.length).toBe(serves);
    expect(await refusal(here.remove(state))).toEqual({ status: 409, code: "crm_busy" });
    await here.ENGINE.start(state);
    expect(world.served.length).toBe(serves + 1);
    expect(await idle()).toMatchObject({ phase: "installed" });
  });

  test("is refused with 409 crm_busy while an install runs", async () => {
    await installed();
    world.serveGate = gate();
    await here.install(state);
    await until(() => world.served.length === 2, "the install reaches the pod");
    expect(await refusal(here.ENGINE.stop(state))).toEqual({ status: 409, code: "crm_busy" });
    expect(world.stopped).toEqual([]);
  });
});
