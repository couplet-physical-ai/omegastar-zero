import { describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Hono } from "hono";

import {
  Actor,
  Config,
  deserializeJsonText,
  NIL_UUID,
  nowTimestamp,
  type OmzEnv,
  onError,
} from "../../../core/index.ts";
import { Manifest, type Release } from "../../../lib/update/release.ts";

// testing.ts stands in for the modules other threads port; the code under test is imported after it.
const { fixture, fixtureWithDb } = await import("../testing.ts");

if (!existsSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../notify/index.ts"))) {
  // `omz_notify`'s `Kind` and `Notification::new` over testing.ts's stand-in, until the notify module is in this tree.
  const notify = "../../notify/index.ts"; // not a literal, so the type checker does not look for it
  const standIn = (await import(notify)) as Record<string, unknown>;
  void mock.module(notify, () => ({
    ...standIn,
    Kind: { ServerUpdate: "server.update" },
    Notification: {
      new: (kind: string, title: string, body: string, url: string) => ({
        kind,
        title,
        subtitle: null,
        body,
        url,
        actor: null,
        thread: null,
        category: null,
        chat: null,
        data: null,
      }),
    },
  }));
}

const { ApplyRequestSchema, router, view } = await import("./api.ts");
const { Checked, SettingsChange, UpdateSettings } = await import("./store.ts");
const { openapi } = await import("../openapi.ts");
type Machine = import("./apply.ts").Machine;

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const METHODS = ["get", "put", "post", "delete", "patch"] as const;

/// Each operation and the command that runs it.
const OPERATIONS: [string, string, string, string][] = [
  ["GET", "/api/v1/server/update", "server.update.status", "omzero server update status"],
  ["POST", "/api/v1/server/update/check", "server.update.check", "omzero server update check"],
  ["POST", "/api/v1/server/update/apply", "server.update.apply", "omzero server update apply"],
  ["GET", "/api/v1/server/update/settings", "server.update.settings", "omzero server update settings"],
  ["PATCH", "/api/v1/server/update/settings", "server.update.settings_set", "omzero server update settings set"],
];

/// The operations of `UpdateApi`: the paths under `/api/v1/server/update` in the module's document.
function operations(): [string, string, string][] {
  const found: [string, string, string][] = [];
  const paths = (openapi() as Json).paths as Record<string, Record<string, Json>>;
  for (const [path, item] of Object.entries(paths)) {
    if (path !== "/api/v1/server/update" && !path.startsWith("/api/v1/server/update/")) continue;
    for (const method of METHODS) {
      const id = item[method]?.operationId;
      if (typeof id === "string") {
        found.push([method.toUpperCase(), path, id]);
      }
    }
  }
  return found;
}

function normalize(text: string): string {
  return text.replace(/[_-]/g, ".").toLowerCase();
}

function admin(): Actor {
  return Actor.user({ id: NIL_UUID, email: "a@example.com", roles: ["admin"] });
}

function release(version: string): Release {
  return {
    version,
    notes: "Fixes",
    notes_url: "https://example.com/notes",
    published_at: "2026-12-20T03:00:00Z",
    assets: {},
    base: null,
    manifest: null,
  };
}

function managed(): Machine {
  return {
    root: true,
    unit: "omegastar-zero.service",
    exe: "/usr/local/lib/omegastar-zero/versions/0.2.4+aaaaaaaa/omzero",
  };
}

describe("update api", () => {
  test("every update operation is a tool and a command", () => {
    const ops = operations();
    expect(ops.length).toBe(OPERATIONS.length);
    for (const [method, path, id, command] of OPERATIONS) {
      expect(
        ops.some(([m, p, i]) => m === method && p === path && i === id),
        `${method} ${path} is not ${id}`,
      ).toBe(true);
      const words = command.split(/\s+/).slice(1);
      expect(normalize(words.join(".")), command).toBe(normalize(id));
      expect(id.startsWith("server.update."), `${id} is an MCP tool of the server tag`).toBe(true);
    }
  });

  test("the router serves every operation and nothing undocumented", async () => {
    const fx = fixture([]);
    try {
      const documented = new Set(operations().map(([m, p]) => `${m} ${p}`));
      const paths = [...new Set(operations().map(([, p]) => p))].toSorted();
      for (const path of paths) {
        for (const lower of METHODS) {
          const method = lower.toUpperCase();
          const app = new Hono<OmzEnv>();
          app.onError(onError);
          app.use("*", async (c, next) => {
            c.set("actor", admin());
            await next();
          });
          app.route("/", router(fx.setup.clone()));
          const init: RequestInit = { method, headers: { "content-type": "application/json" } };
          if (method !== "GET") {
            init.body = "{}";
          }
          const response = await app.request(path, init);
          const code = response.status;
          const body = await response.text();
          const served = code !== 405 && code !== 404;
          const named = documented.has(`${method} ${path}`);
          expect(served, `${method} ${path}: ${code}`).toBe(named);
          if (named) {
            const error = JSON.parse(body) as Json;
            expect(error.error.code, `${method} ${path}`).toBe("setup_incomplete");
          }
        }
      }
      expect(fx.setup.app().mode()).toBe("setup");
    } finally {
      await fx.cleanup();
    }
  });

  // Beyond the Rust tests: each operation on a ready server answers as its schema in the module's document says.
  test("the operations answer as their schemas say", async () => {
    const made = await fixtureWithDb([]);
    if (made === undefined) return;
    const [fx, db] = made;
    const releases = mkdtempSync(join(tmpdir(), "omz-releases-"));
    const before = process.env["OMZ_RELEASE_BASE"];
    try {
      writeFileSync(join(releases, "update.json"), JSON.stringify({ version: "0.999.0", min_from: null }));
      process.env["OMZ_RELEASE_BASE"] = `file://${releases}/`;
      fx.setup.app().setMode("ready");
      const app = new Hono<OmzEnv>();
      app.onError(onError);
      app.use("*", async (c, next) => {
        c.set("actor", admin());
        await next();
      });
      app.route("/", router(fx.setup.clone()));
      const call = async (method: string, path: string, body?: string, type = "application/json") => {
        const init: RequestInit = { method, headers: body === undefined ? {} : { "content-type": type } };
        if (body !== undefined) init.body = body;
        const response = await app.request(path, init);
        return [response.status, JSON.parse(await response.text())] as [number, Json];
      };
      const viewKeys = [
        "current",
        "latest",
        "available",
        "installable",
        "blocked",
        "checked_at",
        "check_error",
        "next_check",
        "source",
        "self_update",
        "run",
        "settings",
      ];
      const settingsKeys = ["check", "check_every_hours", "auto_install", "window"];

      const [shown, status] = await call("GET", "/api/v1/server/update");
      expect(shown).toBe(200);
      expect(Object.keys(status)).toEqual(viewKeys);
      expect([status.latest, status.checked_at, status.run, status.source]).toEqual([null, null, null, `file://${releases}`]);
      expect(Object.keys(status.self_update)).toEqual(["supported", "reason"]);

      const [checkedCode, checked] = await call("POST", "/api/v1/server/update/check");
      expect(checkedCode).toBe(200);
      expect(Object.keys(checked.latest)).toEqual(["version", "published_at", "notes", "notes_url"]);
      expect([checked.latest.version, checked.available, checked.check_error]).toEqual(["0.999.0", true, null]);
      expect(typeof checked.checked_at).toBe("string");
      expect(checked.installable).toBe(checked.self_update.supported);
      const audited = await fx.setup
        .app()
        .db()
        .sql.unsafe("SELECT actor_kind, target, data FROM omz.audit_log WHERE action = 'server.update.check'");
      expect(audited.map((row) => [row["actor_kind"], row["target"], row["data"]])).toEqual([
        ["user", "server", { error: null, latest: "0.999.0" }],
      ]);

      const [settingsCode, settings] = await call("GET", "/api/v1/server/update/settings");
      expect([settingsCode, Object.keys(settings)]).toEqual([200, settingsKeys]);
      const [setCode, set] = await call("PATCH", "/api/v1/server/update/settings", '{"check_every_hours":12,"window":" 04:30 ","auto_install":null}');
      expect([setCode, set]).toEqual([200, { check: true, check_every_hours: 12, auto_install: false, window: "04:30" }]);
      const [, again] = await call("GET", "/api/v1/server/update/settings");
      expect(again).toEqual(set);
      const [hoursCode, hours] = await call("PATCH", "/api/v1/server/update/settings", '{"check_every_hours":25}');
      expect([hoursCode, hours.error.code, Object.keys(hours.error.fields)]).toEqual([400, "invalid_hours", ["check_every_hours"]]);
      const [windowCode, window] = await call("PATCH", "/api/v1/server/update/settings", '{"window":"4:00"}');
      expect([windowCode, window.error.code, Object.keys(window.error.fields)]).toEqual([400, "invalid_window", ["window"]]);
      const [unknownCode] = await call("PATCH", "/api/v1/server/update/settings", '{"every":3}');
      expect(unknownCode).toBe(422);

      const [typeCode] = await call("POST", "/api/v1/server/update/apply", "{}", "text/plain");
      expect(typeCode).toBe(415);
      const [unknownApply] = await call("POST", "/api/v1/server/update/apply", '{"versions":"1"}');
      expect(unknownApply).toBe(422);
      if (!checked.self_update.supported) {
        // Not a root systemd service here: the installer updates this server.
        const [applyCode, refused] = await call("POST", "/api/v1/server/update/apply");
        expect([applyCode, refused.error.code, refused.error.message]).toEqual([
          409,
          "update_unsupported",
          checked.self_update.reason,
        ]);
        const [, withVersion] = await call("POST", "/api/v1/server/update/apply", '{"version":null}');
        expect(withVersion.error.code).toBe("update_unsupported");
      }
    } finally {
      if (before === undefined) delete process.env["OMZ_RELEASE_BASE"];
      else process.env["OMZ_RELEASE_BASE"] = before;
      rmSync(releases, { recursive: true, force: true });
      await fx.cleanup();
      await db.drop();
    }
  });

  // Beyond the Rust tests: the bodies read as serde read `SettingsChange` and `ApplyRequest`, and the extractors run
  // before the handler's own checks (`Json` before `actor.require` and the setup check).
  test("request bodies are refused before the handler's checks", async () => {
    const fx = fixture([]);
    try {
      const send = async (actor: Actor, method: string, path: string, body?: string, type = "application/json") => {
        const app = new Hono<OmzEnv>();
        app.onError(onError);
        app.use("*", async (c, next) => {
          c.set("actor", actor);
          await next();
        });
        app.route("/", router(fx.setup.clone()));
        const init: RequestInit = { method, headers: body === undefined ? {} : { "content-type": type } };
        if (body !== undefined) init.body = body;
        const response = await app.request(path, init);
        const json = JSON.parse(await response.text()) as Json;
        return [response.status, json.error.code] as [number, string];
      };
      // A float, a value out of u8 range, a wrong type, an unknown and a duplicate key: 422 `invalid_body`.
      const settings = "/api/v1/server/update/settings";
      const patch = (body: string, actor = admin()) => send(actor, "PATCH", settings, body);
      expect(await patch('{"check_every_hours":12.0}')).toEqual([422, "invalid_body"]);
      expect(await patch('{"check_every_hours":256}')).toEqual([422, "invalid_body"]);
      expect(await patch('{"check_every_hours":-1}')).toEqual([422, "invalid_body"]);
      expect(await patch('{"check":"yes"}')).toEqual([422, "invalid_body"]);
      expect(await patch('{"window":3}')).toEqual([422, "invalid_body"]);
      expect(await patch('{"every":3}')).toEqual([422, "invalid_body"]);
      expect(await patch('{"check":true,"check":false}')).toEqual([422, "invalid_body"]);
      // Every field is an `Option`: `null` and absent are `None`, so these reach the setup check.
      expect((await patch('{"check":null,"check_every_hours":null,"auto_install":null,"window":null}'))[1]).toBe(
        "setup_incomplete",
      );
      expect((await patch("{}"))[1]).toBe("setup_incomplete");
      // `Json` runs before `actor.require`: a reader with a bad body gets 422, with a good one 403.
      const reader = Actor.user({ id: NIL_UUID, email: "r@example.com", roles: ["platform:read"] });
      expect((await patch('{"check_every_hours":12.0}', reader))[0]).toBe(422);
      expect((await patch('{"every":3}', reader))[0]).toBe(422);
      expect((await send(reader, "PATCH", settings, "{}", "text/plain"))[0]).toBe(415);
      expect((await patch('{"check_every_hours":12}', reader))[0]).toBe(403);
      expect((await send(Actor.anonymous(), "PATCH", settings, '{"every":3}'))[0]).toBe(422);
      expect((await send(Actor.anonymous(), "PATCH", settings, "{}"))[0]).toBe(401);

      const apply = "/api/v1/server/update/apply";
      expect(await send(admin(), "POST", apply, '{"versions":"1"}')).toEqual([422, "invalid_body"]);
      expect(await send(admin(), "POST", apply, '{"version":1}')).toEqual([422, "invalid_body"]);
      expect((await send(reader, "POST", apply, '{"version":1}'))[0]).toBe(422);
      expect((await send(reader, "POST", apply, "{}", "text/plain"))[0]).toBe(415);
      expect((await send(reader, "POST", apply, '{"version":null}'))[0]).toBe(403);
      expect((await send(reader, "POST", apply))[0]).toBe(403);
      expect((await send(admin(), "POST", apply, "{}"))[1]).toBe("setup_incomplete");
    } finally {
      await fx.cleanup();
    }
  });

  // Beyond the Rust tests: every `Option` of the views is written as `null` (none has `skip_serializing_if`).
  test("the status writes every field, null for none", () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-update-"));
    try {
      const config = Config.default();
      config.dataDir = dir;
      const checked = { ...Checked.default(), release: { ...release("0.999.0"), notes_url: null, published_at: null } };
      const shown = view(config, checked, UpdateSettings.default(), managed());
      expect(JSON.stringify(shown.latest)).toBe('{"version":"0.999.0","published_at":null,"notes":"Fixes","notes_url":null}');
      expect(JSON.stringify(shown.self_update)).toBe('{"supported":true,"reason":null}');
      const text = JSON.stringify(view(config, Checked.default(), UpdateSettings.default(), managed()));
      expect(text).toContain('"latest":null,"available":false,"installable":false,"blocked":null,"checked_at":null,"check_error":null,');
      expect(text).toContain('"run":null,"settings":{"check":true,"check_every_hours":6,"auto_install":false,"window":"03:00"}}');
      const off = view(config, Checked.default(), { ...UpdateSettings.default(), check: false }, managed());
      expect(JSON.stringify(off)).toContain('"next_check":null,');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the status says what is new and whether it installs here", () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-update-"));
    try {
      const config = Config.default();
      config.dataDir = dir;
      const none = view(config, Checked.default(), UpdateSettings.default(), managed());
      expect([none.available, none.installable, none.latest]).toEqual([false, false, null]);
      expect(none.self_update.supported).toBe(true);
      expect(none.next_check).not.toBeNull();
      expect(none.source).toBe("GitHub Releases");
      const checked = { ...Checked.default(), at: nowTimestamp(), release: release("0.999.0") };
      const newer = view(config, checked, UpdateSettings.default(), managed());
      expect([newer.available, newer.installable, newer.blocked]).toEqual([true, true, null]);
      expect(newer.latest?.notes).toBe("Fixes");
      const dev = { ...managed(), exe: "/srv/omz/target/debug/omzero" };
      const here = view(config, checked, UpdateSettings.default(), dev);
      expect(here.installable).toBe(false);
      expect(here.self_update.supported).toBe(false);
      // The reason shows when there is something new.
      expect(here.blocked).toContain("not from a release");
      const manual = {
        ...Checked.default(),
        release: {
          ...release("0.999.0"),
          manifest: { ...Manifest.default(), version: "0.999.0", manual: true },
        },
      };
      const marked = view(config, manual, UpdateSettings.default(), managed());
      expect([marked.available, marked.installable]).toEqual([true, false]);
      expect(marked.blocked).toContain("manual upgrade");
      const older = { ...Checked.default(), release: release("0.0.1") };
      const current = view(config, older, UpdateSettings.default(), dev);
      expect([current.available, current.blocked]).toEqual([false, null]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Beyond the Rust tests: the `#[serde(default)]` bodies read as before once the OpenAPI document registered
  // them (the document's `default: null` is metadata only). Missing and `null` fields are left out, so a change
  // keeps them as they are.
  test("the documented bodies read as serde reads them", () => {
    expect(Object.keys(openapi().paths)).toContain("/api/v1/server/update/settings");
    const read = deserializeJsonText;
    expect(read("{}", ApplyRequestSchema)).toEqual({ version: undefined });
    expect(read('{"version":null}', ApplyRequestSchema)).toEqual({ version: undefined });
    expect(read('{"version":"0.3.0"}', ApplyRequestSchema)).toEqual({ version: "0.3.0" });
    expect(() => read('{"v":1}', ApplyRequestSchema)).toThrow();
    const none = { check: undefined, check_every_hours: undefined, auto_install: undefined, window: undefined };
    expect(read("{}", SettingsChange.schema)).toEqual(none);
    const nulls = '{"check":null,"check_every_hours":null,"auto_install":null,"window":null}';
    expect(read(nulls, SettingsChange.schema)).toEqual(none);
    const kept = UpdateSettings.default();
    expect(SettingsChange.applyTo(read(nulls, SettingsChange.schema), kept)).toEqual(kept);
    expect(read('{"check_every_hours":12}', SettingsChange.schema)).toEqual({ ...none, check_every_hours: 12 });
    expect(() => read('{"check_every_hours":256}', SettingsChange.schema)).toThrow();
    expect(() => read('{"x":1}', SettingsChange.schema)).toThrow();
  });
});
