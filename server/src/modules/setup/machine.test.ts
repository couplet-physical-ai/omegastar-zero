import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { F64, parseJson, Secret, SETUP_COMPLETE, settings } from "../../core/index.ts";
import type { Saved as SavedShape } from "./machine.ts";
import type { Status, Step, StepId } from "./state.ts";
import { CODE, config, fixture, fixtureWith, fixtureWithDb, steps, tempdir } from "./testing.ts";

// After testing.ts, which stands in for modules other threads port (see there).
const { Database, STATE_KEY, Saved, Start, load } = await import("./machine.ts");
const { SetupError } = await import("./error.ts");
const { Dsn } = await import("./database.ts");
const pairing = await import("./pairing.ts");
const { StepId: StepIds } = await import("./state.ts");

function withStatus(id: StepId, status: Status): Step {
  return { id, label: "old label", status, progress: 0, detail: "" };
}

function notRoot() {
  return new SetupError({ kind: "NotRoot" });
}

describe("machine", () => {
  test("restarts rerun interrupted and failed background steps", () => {
    const saved: SavedShape = {
      steps: [
        withStatus("admin", "failed"),
        withStatus("images", "running"),
        withStatus("database", "done"),
        withStatus("sso", "failed"),
        withStatus("keycloak", "done"),
      ],
      domain: "work.example.com",
    };
    for (const id of ["vaultwarden", "zulip", "identity", "passwords", "chat", "domain"] as const) {
      saved.steps.push(withStatus(id, "failed"));
    }
    const normal = Saved.normalized(saved, Database.Attached);
    expect(normal.steps.map((step) => step.id)).toEqual([...StepIds.ALL]);
    expect(normal.steps.every((step) => step.label === StepIds.label(step.id))).toBe(true);
    expect(normal.steps.map((step) => step.status)).toEqual([
      "pending",
      "done",
      "done",
      "pending",
      "pending",
      "pending",
      "pending",
      "pending",
      "pending",
      "failed",
      "failed",
    ]);
    expect(normal.domain).toBe("work.example.com");

    const lost = Saved.normalized(saved, Database.Missing);
    expect(lost.steps[1]?.status).toBe("pending");
    expect(lost.steps[2]?.status).toBe("pending");
    expect(Saved.normalized(Saved.default(), Database.Missing).steps.length).toBe(StepIds.ALL.length);
  });

  // A `setup.json` kept from an earlier install, whose namespace and database are gone: the services start again.
  test("a missing database sends every step after images back to pending", () => {
    const saved: SavedShape = {
      steps: StepIds.ALL.map((id) => ({ ...withStatus(id, "done"), progress: 100, detail: "old" })),
      domain: "work.example.com",
    };
    const lost = Saved.normalized(saved, Database.Missing);
    expect(lost.steps.map((step) => [step.id, step.status, step.progress, step.detail])).toEqual(
      StepIds.ALL.map((id) => (id === "images" ? [id, "done", 100, "old"] : [id, "pending", 0, ""])),
    );
    expect(lost.domain).toBe("work.example.com");
    const kept = Saved.normalized(saved, Database.Attached);
    expect(kept.steps.every((step) => step.status === "done")).toBe(true);
  });

  test("steps begin only from the allowed statuses", async () => {
    const fx = fixture(["images"]);
    try {
      const setup = fx.setup;
      expect(setup.begin("images", Start.PendingOrFailed)).toBe(false);
      setup.progress("database", 7, "old");
      expect(setup.begin("database", Start.Pending)).toBe(true);
      const step = setup.state().steps.find((s) => s.id === "database");
      expect([step?.status, step?.progress, step?.detail]).toEqual(["running", 0, ""]);
      expect(setup.begin("database", Start.PendingOrFailed)).toBe(false);

      await setup.settle("database", notRoot());
      expect(setup.begin("database", Start.Pending)).toBe(false);
      expect(setup.begin("database", Start.PendingOrFailed)).toBe(true);
    } finally {
      await fx.cleanup();
    }
  });

  test("progress and outcomes are published and saved", async () => {
    const fx = fixture([]);
    try {
      const setup = fx.setup;
      const changes = setup.subscribe();
      let changed = false;
      const stop = changes.subscribe(() => {
        changed = true;
      });
      setup.progress("images", 250, "redis 1 of 2 MB");
      expect(changed).toBe(true);
      changed = false;
      const step = changes.get().steps.find((s) => s.id === "images");
      expect([step?.progress, step?.detail]).toEqual([100, "redis 1 of 2 MB"]);
      setup.progress("images", 100, "redis 1 of 2 MB");
      expect(changed).toBe(false);
      stop();

      await setup.settle("images", "2 images");
      const done = setup.state().steps.find((s) => s.id === "images");
      expect([done?.status, done?.progress, done?.detail]).toEqual(["done", 100, "2 images"]);
      await setup.settle("database", notRoot());
      const failed = setup.state().steps.find((s) => s.id === "database");
      expect(failed?.status).toBe("failed");
      expect(failed?.detail).toBe(notRoot().chain());

      const file = Saved.parse(JSON.parse(readFileSync(join(fx.dir.path(), "setup.json"), "utf8")));
      expect(file.steps).toEqual(setup.state().steps);
      expect(setup.state().pairing_code).toBeUndefined();
      expect(setup.stateWithCode().pairing_code).toBe(CODE);
    } finally {
      await fx.cleanup();
    }
  });

  test("only failed steps reset", async () => {
    const fx = fixture(["images"]);
    try {
      expect(fx.setup.reset("images")).toBe(false);
      expect(fx.setup.reset("database")).toBe(false);
      await fx.setup.settle("database", notRoot());
      expect(fx.setup.reset("database")).toBe(true);
      expect(fx.setup.state().steps.find((s) => s.id === "database")?.status).toBe("pending");
    } finally {
      await fx.cleanup();
    }
  });

  test("a chosen domain reopens its step and moves the public urls", async () => {
    const fx = fixture(["domain"]);
    try {
      const setup = fx.setup;
      expect(setup.public().host).toBe("203.0.113.7:7443");
      await setup.chooseDomain("work.example.com");
      expect(setup.chosenDomain()).toBe("work.example.com");
      const step = setup.state().steps.find((s) => s.id === "domain");
      expect([step?.status, step?.detail]).toEqual(["pending", ""]);
      expect(setup.public().host).toBe("203.0.113.7:7443");
      const domain = setup.domain();
      setup.announceDomain("work.example.com");
      expect(domain.get()).toBe("work.example.com");
      expect(setup.public().host).toBe("work.example.com");
      const file = readFileSync(join(fx.dir.path(), "setup.json"), "utf8");
      expect(file).toContain("work.example.com");
    } finally {
      await fx.cleanup();
    }
  });

  test("a wake-up waits for the driver, and wake-ups before it count once", async () => {
    const fx = fixture([]);
    try {
      fx.setup.wake();
      fx.setup.wake();
      await fx.setup.woken();
      const next = fx.setup.woken().then(() => "woken");
      expect(await Promise.race([next, Bun.sleep(20).then(() => "waiting")])).toBe("waiting");
      fx.setup.wake();
      expect(await next).toBe("woken");
    } finally {
      await fx.cleanup();
    }
  });

  test("the saved or configured domain is used from the start", async () => {
    const dir = tempdir();
    const configured = config(dir);
    configured.domain = "config.example.com";
    const fx = fixtureWith({ steps: steps([]), domain: null }, configured.clone(), dir);
    expect(fx.setup.public().host).toBe("config.example.com");

    const other = tempdir();
    const saved = fixtureWith({ steps: steps([]), domain: "saved.example.com" }, configured, other);
    expect(saved.setup.public().host).toBe("saved.example.com");
    await fx.cleanup();
    await saved.cleanup();
  });

  test("service settings need the database and the admin secrets", async () => {
    const fx = fixture([]);
    let missing = catching(() => fx.setup.serviceEnv());
    expect(missing.chain()).toContain("the database");
    fx.setup.setDsn(Dsn.parse("postgres://u:p@db.example.com/omz"));
    const env = fx.setup.serviceEnv();
    expect(env.keycloakAdmin.expose()).toBe("kcpw");
    expect(env.vaultToken.expose()).toBe("vwtoken");
    expect(env.dsn.url).toBe("postgres://u:p@db.example.com/omz");

    const dir = tempdir();
    const configured = config(dir);
    configured.databaseUrl = new Secret("postgres://u:p@db.example.com/omz");
    configured.vault.adminPassword = undefined;
    const second = fixtureWith({ steps: steps([]), domain: null }, configured.clone(), dir);
    missing = catching(() => second.setup.serviceEnv());
    expect(missing.chain()).toContain("vault.admin_password");

    const third = tempdir();
    configured.vault.adminPassword = new Secret("v");
    configured.keycloak.adminPassword = undefined;
    configured.dataDir = third.path();
    const last = fixtureWith({ steps: steps([]), domain: null }, configured, third);
    missing = catching(() => last.setup.serviceEnv());
    expect(missing.chain()).toContain("keycloak.admin_password");
    for (const made of [fx, second, last]) {
      await made.cleanup();
    }
  });

  test("state loads from the file before the database", async () => {
    const fx = fixture([]);
    try {
      expect((await load(fx.setup.app())).steps).toEqual(steps([]));
      await fx.setup.settle("images", "done");
      await fx.setup.settle("database", "done");
      const loaded = await load(fx.setup.app());
      expect(loaded.steps[0]?.status).toBe("done");
      // No database attached.
      expect(loaded.steps[1]?.status).toBe("pending");
      writeFileSync(join(fx.dir.path(), "setup.json"), "garbage");
      expect((await load(fx.setup.app())).steps).toEqual(steps([]));
    } finally {
      await fx.cleanup();
    }
  });

  test("with a database the state lives in settings and completion ends setup", async () => {
    const made = await fixtureWithDb(["images"]);
    if (made === undefined) {
      return;
    }
    const [fx, db] = made;
    try {
      const setup = fx.setup;
      await setup.settle("database", "PostgreSQL");
      const pool = setup.app().db().pool();
      const stored = await settings.get(pool, STATE_KEY, (value) => Saved.parse(value));
      expect(stored?.steps[1]?.status).toBe("done");
      rmSync(join(fx.dir.path(), "setup.json"));
      expect((await load(setup.app())).steps[1]?.status).toBe("done");

      const code = pairing.path(fx.dir.path());
      writeFileSync(code, "OMZ1-x");
      expect(setup.app().mode()).toBe("setup");
      await setup.complete();
      expect(setup.app().mode()).toBe("ready");
      expect(existsSync(code)).toBe(false);
      const complete = await settings.get<boolean>(pool, SETUP_COMPLETE);
      expect(complete).toBe(true);
    } finally {
      await fx.cleanup();
      await db.drop();
    }
  });

  // serde reads `progress` as a `u8`. It refuses a stored float such as `50.0`.
  // Loading warns and falls back to `setup.json`. The integer `50` is accepted.
  test("a stored float progress is refused for a u8", () => {
    const fromDb = parseJson(savedText("50.0")) as { steps: { progress: unknown }[] };
    expect(fromDb.steps[0]?.progress).toBeInstanceOf(F64);
    // `settings::get` is `serde_json::from_value` (only "JSON encoding failed" reaches the log on either side).
    expect(() => Saved.parse(fromDb)).toThrow();
    expect(() => Saved.parse(parseJson(savedText("1.0")))).toThrow();
    // `setup.json` is `serde_json::from_str`.
    expect(() => Saved.fromStr(savedText("50.0"))).toThrow();
    const integral = Saved.parse(parseJson(savedText("50")));
    expect(integral.steps[0]?.progress).toBe(50);
    expect(Saved.fromStr(savedText("50")).steps[0]?.progress).toBe(50);
  });

  // Not in the Rust tests: `Saved` has `#[serde(default)]` on `domain` but no `skip_serializing_if`, so `setup.json`
  // and the `setup.state` setting write `"domain": null`; a missing `domain` reads as none.
  test("the saved state is written as serde writes it", async () => {
    const fx = fixture([]);
    try {
      await fx.setup.settle("images", "2 images");
      const file = readFileSync(join(fx.dir.path(), "setup.json"), "utf8");
      const lines = file.split("\n");
      expect(lines.slice(0, 9)).toEqual([
        "{",
        '  "steps": [',
        "    {",
        '      "id": "images",',
        '      "label": "Download service images",',
        '      "status": "done",',
        '      "progress": 100,',
        '      "detail": "2 images"',
        "    },",
      ]);
      expect(file.endsWith('  ],\n  "domain": null\n}')).toBe(true);
      await fx.setup.chooseDomain("work.example.com");
      expect(readFileSync(join(fx.dir.path(), "setup.json"), "utf8").endsWith('  ],\n  "domain": "work.example.com"\n}')).toBe(
        true,
      );
      expect(Saved.fromStr('{"steps":[]}')).toEqual({ steps: [], domain: null });
      expect(Saved.fromStr('{"steps":[],"domain":null}')).toEqual({ steps: [], domain: null });
      // `steps` has no default, so a state without it is refused.
      expect(() => Saved.fromStr('{"domain":null}')).toThrow();
      // A sequence reads as the struct: an empty one lacks `steps`, one element is enough (`domain` defaults).
      expect(() => Saved.fromStr("[]")).toThrow();
      expect(Saved.fromStr("[[]]")).toEqual({ steps: [], domain: null });
    } finally {
      await fx.cleanup();
    }
  });

  test("a stored float progress makes load fall back to the file", async () => {
    const made = await fixtureWithDb([]);
    if (made === undefined) {
      return;
    }
    const [fx, db] = made;
    try {
      const setup = fx.setup;
      await setup.settle("images", "done");
      const sql = setup.app().db().pool();
      const put = (value: string) =>
        sql.unsafe("UPDATE omz.settings SET value = $1::text::jsonb WHERE key = $2", [value, STATE_KEY]);
      await put(storedText("50.0"));
      let loaded = await load(setup.app());
      expect(loaded.steps.find((step) => step.id === "keycloak")?.status).toBe("pending");
      expect(loaded.steps.find((step) => step.id === "images")?.status).toBe("done");
      await put(storedText("50"));
      loaded = await load(setup.app());
      expect(loaded.steps.find((step) => step.id === "keycloak")?.status).toBe("done");
      expect(loaded.steps.find((step) => step.id === "images")?.progress).toBe(50);
    } finally {
      await fx.cleanup();
      await db.drop();
    }
  });

  test("completion needs the database", async () => {
    const fx = fixture([]);
    try {
      let failed = false;
      try {
        await fx.setup.complete();
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
      expect(fx.setup.app().mode()).toBe("setup");
    } finally {
      await fx.cleanup();
    }
  });
});

/// A saved state whose `images` step has the progress `progress`, as JSON text.
function savedText(progress: string): string {
  return `{"steps":[{"id":"images","label":"x","status":"running","progress":${progress},"detail":""}],"domain":null}`;
}

/// A saved state with `images` (progress `progress`) and `keycloak` done, as JSON text.
function storedText(progress: string): string {
  return (
    `{"steps":[{"id":"images","label":"x","status":"done","progress":${progress},"detail":""},` +
    `{"id":"keycloak","label":"x","status":"done","progress":100,"detail":""}],"domain":null}`
  );
}

function catching(run: () => unknown): InstanceType<typeof SetupError> {
  try {
    run();
  } catch (error) {
    if (error instanceof SetupError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a SetupError");
}
