import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import {
  Actor,
  type AppState,
  deserializeJsonText,
  f64,
  jsonText,
  type ModuleSpec,
  type OmzEnv,
  SerdeError,
  settings as coreSettings,
} from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../core/testing.ts";
import { MIGRATOR } from "./migrations/index.ts";
import * as settings from "./settings.ts";

function platform(): ModuleSpec {
  return {
    id: "platform",
    name: "Platform",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes: (state: AppState) => {
      const app = new Hono<OmzEnv>();
      app.get("/api/v1/platform/settings", (c) => settings.list(c, state));
      app.get("/api/v1/platform/settings/:key", (c) => settings.get(c, state));
      app.put("/api/v1/platform/settings/:key", (c) => settings.set(c, state));
      app.delete("/api/v1/platform/settings/:key", (c) => settings.reset(c, state));
      return app;
    },
    openapi: () => ({}) as never,
  };
}

const admin = Actor.user({ id: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", email: "a@example.com", roles: ["admin"] });
const member = Actor.user({ id: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c", email: "m@example.com", roles: ["member"] });

async function withApp(
  actor: Actor,
  run: (app: Hono<OmzEnv>, state: AppState) => Promise<void>,
): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const state = testState([platform()], { authenticator: fixedAuthenticator(actor) });
  try {
    await state.attachDb(await temp.connect());
    await run(moduleApp(state), state);
  } finally {
    await state.dbIfAttached()?.close();
    await temp.drop();
  }
}

function put(app: Hono<OmzEnv>, key: string, body: string) {
  return app.request(`/api/v1/platform/settings/${key}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body,
  });
}

/// A `SettingValue` read by core's serde layer as axum's `Json` reads it, or `refused`.
function read(text: string): unknown {
  try {
    return deserializeJsonText(text, settings.SettingValueSchema, { paths: true });
  } catch (error) {
    if (error instanceof SerdeError) return "refused";
    throw error;
  }
}

describe("settings", () => {
  test("setting keys", () => {
    expect(settings.MAX_BATCH_OPS).toBe("apis.max_batch_ops");
    expect(settings.URL_HOSTS).toBe("plugins.url_hosts");
    expect(settings.MAX_BUNDLE_MB).toBe("plugins.max_bundle_mb");
  });

  test("a setting value needs the value key, null included", () => {
    expect(read("{}")).toBe("refused");
    expect(read('{"value":null}')).toEqual({ value: null });
    expect(read('{"value":1,"other":2}')).toEqual({ value: 1 });
    // A `serde_json::Value`: `2.0` stays a float.
    expect(jsonText(read('{"value":2.0}'))).toBe('{"value":2.0}');
  });

  test("list, get, set and reset", async () => {
    await withApp(admin, async (app, state) => {
      const listed = await app.request("/api/v1/platform/settings");
      expect(listed.status).toBe(200);
      const text = await listed.text();
      const page = JSON.parse(text) as { items: { key: string }[]; next_cursor: null };
      expect(page.items.map((s) => s.key)).toEqual([
        "workspace.name",
        "layout.home",
        "apis.max_batch_ops",
        "plugins.url_hosts",
        "plugins.max_bundle_mb",
        "docs.blob_store",
      ]);
      expect(page.next_cursor).toBeNull();
      expect(text).toContain(
        '{"key":"apis.max_batch_ops","description":"The most ops one _batch request of a config API may hold.",' +
          '"schema":{"format":"int64","maximum":1000,"minimum":1,"type":"integer"},"value":100,"default":100}',
      );

      const one = await app.request("/api/v1/platform/settings/docs.blob_store");
      expect(await one.json()).toEqual({
        key: "docs.blob_store",
        description:
          "Where Docs keeps new uploads: pg in the database, backed up with it; fs as files under docs-blobs in the " +
          "data directory, which then joins the backup set. Older files stay readable.",
        schema: expect.anything(),
        value: "pg",
        default: "pg",
      });

      const missing = await app.request("/api/v1/platform/settings/nope");
      expect(missing.status).toBe(404);
      expect(((await missing.json()) as { error: { message: string } }).error.message).toBe("setting not found");

      const set = await put(app, "apis.max_batch_ops", '{"value":7}');
      expect(set.status).toBe(200);
      expect(((await set.json()) as { value: unknown }).value).toBe(7);
      expect(await settings.maxBatchOps(state.db().pool())).toBe(7n);
      expect(await settings.value(state.db().pool(), settings.MAX_BATCH_OPS)).toBe(7);

      const tooBig = await put(app, "apis.max_batch_ops", '{"value":1001}');
      expect(tooBig.status).toBe(400);
      expect(((await tooBig.json()) as { error: { code: string } }).error.code).toBe("invalid_input");

      const isNull = await put(app, "apis.max_batch_ops", '{"value":null}');
      expect(isNull.status).toBe(400);
      expect(await isNull.json()).toMatchObject({
        error: {
          code: "invalid_input",
          message: "value: must not be null; DELETE resets a setting",
          fields: { value: "must not be null; DELETE resets a setting" },
        },
      });

      const noValue = await put(app, "apis.max_batch_ops", "{}");
      expect(noValue.status).toBe(400);
      const noValueError = ((await noValue.json()) as { error: { code: string; fields?: Record<string, string> } }).error;
      expect(noValueError.code).toBe("invalid_body");
      expect(Object.keys(noValueError.fields ?? {})).toEqual([]);

      // The value is the body's `serde_json::Value`: `2.0` is a float, which an integer setting refuses.
      const float = await put(app, "apis.max_batch_ops", '{"value":2.0}');
      expect(float.status).toBe(400);
      expect(((await float.json()) as { error: { message: string } }).error.message).toBe("value: must be an integer");

      const reset = await app.request("/api/v1/platform/settings/apis.max_batch_ops", { method: "DELETE" });
      expect(reset.status).toBe(200);
      expect(((await reset.json()) as { value: unknown }).value).toBe(100);

      // A stored float is not a count (`Value::as_u64` of `5.0` is `None`), and stays `5.0` on the wire.
      const pool = state.db().pool();
      await coreSettings.set(pool, "platform.apis.max_batch_ops", f64(5));
      expect(await settings.maxBatchOps(pool)).toBe(1n);
      expect(await (await app.request("/api/v1/platform/settings/apis.max_batch_ops")).text()).toContain('"value":5.0,');
      // `as_u64` reads stored counts above 2^53 exactly, up to `u64::MAX`. Negative values and larger values are not
      // counts. They remain unchanged on the wire.
      const counts: [string, bigint][] = [
        ["9007199254740993", 9007199254740993n],
        ["18446744073709551615", 18446744073709551615n],
        ["-1", 1n],
        ["-9007199254740993", 1n],
        ["18446744073709551616", 1n],
      ];
      for (const [stored, count] of counts) {
        await pool.unsafe(
          "INSERT INTO omz.settings (key, value) VALUES ('platform.apis.max_batch_ops', $1::text::jsonb) " +
            "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
          [stored],
        );
        expect(await settings.maxBatchOps(pool)).toBe(count);
        const shown = await (await app.request("/api/v1/platform/settings/apis.max_batch_ops")).text();
        expect(shown).toContain(`"value":${stored === "18446744073709551616" ? "1.8446744073709552e+19" : stored},`);
      }
      await pool.unsafe("DELETE FROM omz.settings WHERE key = 'platform.apis.max_batch_ops'");

      const hosts = await put(app, "plugins.url_hosts", '{"value":["a.example.com"]}');
      expect(((await hosts.json()) as { value: unknown }).value).toEqual(["a.example.com"]);

      const audit = await state
        .db()
        .pool()
        .unsafe("SELECT action, target FROM omz.audit_log ORDER BY at, id");
      expect(audit.map((r) => r["action"])).toEqual([
        "platform.settings.set",
        "platform.settings.reset",
        "platform.settings.set",
      ]);
    });
  });

  test("members read, only admins write", async () => {
    await withApp(member, async (app) => {
      expect((await app.request("/api/v1/platform/settings")).status).toBe(200);
      expect((await put(app, "workspace.name", '{"value":"X"}')).status).toBe(403);
      const reset = await app.request("/api/v1/platform/settings/workspace.name", { method: "DELETE" });
      expect(reset.status).toBe(403);
      // axum reads the body before the handler checks the permission; the key is looked up after it.
      const badBody = await put(app, "workspace.name", '{"other":1}');
      expect(badBody.status).toBe(400);
      expect(((await badBody.json()) as { error: { code: string } }).error.code).toBe("invalid_body");
      expect((await put(app, "nope", '{"value":"X"}')).status).toBe(403);
      expect((await app.request("/api/v1/platform/settings/nope", { method: "DELETE" })).status).toBe(403);
    });
  });

  test("anonymous callers are refused", async () => {
    await withApp(Actor.anonymous(), async (app) => {
      expect((await app.request("/api/v1/platform/settings")).status).toBe(401);
      expect((await app.request("/api/v1/platform/settings/workspace.name")).status).toBe(401);
      // The path and the body are extracted before the handler checks the caller.
      const badPath = await app.request("/api/v1/platform/settings/%FF");
      expect(badPath.status).toBe(400);
      expect(((await badPath.json()) as { error: { message: string } }).error.message).toBe(
        "Invalid URL: Invalid UTF-8 in `key`",
      );
      const badBody = await put(app, "workspace.name", "{");
      expect(badBody.status).toBe(400);
      expect(((await badBody.json()) as { error: { code: string } }).error.code).toBe("invalid_body");
      expect((await put(app, "workspace.name", '{"value":"X"}')).status).toBe(401);
    });
  });
});
