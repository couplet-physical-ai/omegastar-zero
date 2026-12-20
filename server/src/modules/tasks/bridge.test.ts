
import { describe, expect, test } from "bun:test";

import { HttpClient, OmzError, settings, uuidFromU128 } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import {
  cachedSession,
  forgetSession,
  forgetSetting,
  keepSession,
  keptSetting,
  keySecret,
  memberPermissions,
  notSetUp,
  systemSession,
  workspace,
  connect,
} from "./bridge.ts";
import { ENDPOINT_SETTING, EndpointSchema } from "./engine.ts";
import { url as hookUrl, URL_SETTING as HOOK_URL_SETTING } from "./hooks.ts";
import { engineError, Kaneo } from "./kaneo.ts";

/** An adopted engine's endpoint at `url`. */
function at(url: string): { url: string; origin: string; managed: boolean } {
  return { url, origin: "http://o", managed: false };
}

/** An engine like Kaneo with password registration off: only its first account signs up. */
class Engine {
  password: string | null = null;
  signUps = 0;
  sessions = 0;
}

function refusal(status: number, message: string): Response {
  return Response.json({ message }, { status });
}

function newSession(engine: Engine): Response {
  const n = engine.sessions;
  engine.sessions += 1;
  return Response.json({}, { status: 200, headers: { "set-auth-token": `session-${n}` } });
}

function listen(engine: Engine): { url: string; stop: () => void } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = (await request.json()) as { password?: unknown };
      if (path === "/api/auth/sign-in/email") {
        // Slow enough that two first calls both get here before either signs up.
        await Bun.sleep(50);
        if (body.password === "down") {
          return refusal(500, "down");
        }
        const known = engine.password;
        if (known !== null && known === body.password) {
          return newSession(engine);
        }
        return refusal(401, "Invalid email or password");
      }
      if (path === "/api/auth/sign-up/email") {
        engine.signUps += 1;
        if (engine.password !== null) {
          return refusal(400, "Password registration is currently disabled");
        }
        engine.password = typeof body.password === "string" ? body.password : null;
        return newSession(engine);
      }
      return new Response(null, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

function sessionsAreKeptPerEngineAndForgotten(): void {
  keepSession("http://a", "t1");
  expect(cachedSession("http://a")).toBe("t1");
  expect(cachedSession("http://b")).toBeNull();
  forgetSession();
  expect(cachedSession("http://a")).toBeNull();
}


const pw = (): Promise<string> => Promise.resolve("pw");
const unread = (): Promise<string> => Promise.reject(engineError("the password was read"));

const status = (error: unknown) => (error instanceof OmzError ? error.status() : error);

describe("bridge", () => {
  /** One test, since the system session is the process's. */
  test("the system account signs up once and sessions are kept per engine", async () => {
    const engine = new Engine();
    const { url, stop } = listen(engine);
    try {
      const kaneo = new Kaneo(new HttpClient({}), url, url);
      const [one, two] = await Promise.all([systemSession(kaneo, null, pw), systemSession(kaneo, null, pw)]);
      expect(one, "the second first call takes the first one's session").toBe(two);
      expect(engine.signUps).toBe(1);
      const again = await systemSession(kaneo, one, pw);
      expect(again, "a refused session is not used again").not.toBe(one);
      const kept = await systemSession(kaneo, "older", unread);
      expect(kept).toBe(again);
      const down = await systemSession(kaneo, again, () => Promise.resolve("down")).then(
        () => null,
        (error: unknown) => error,
      );
      expect(down).toBeInstanceOf(Error);
      expect(String((down as Error).message)).toContain("500");
      expect(engine.signUps).toBe(1);
      forgetSession();
      sessionsAreKeptPerEngineAndForgotten();
    } finally {
      stop();
    }
  });

  test("names and refusals", () => {
    expect(keySecret(uuidFromU128(1n))).toBe("key:00000000-0000-0000-0000-000000000001");
    const error = notSetUp("x");
    expect(error.status()).toBe(503);
    expect(error.body().error.code).toBe("tasks_not_set_up");
    expect(memberPermissions().task ?? []).toContain("assign");
    expect(memberPermissions().project ?? []).not.toContain("delete");
  });

  // Stored settings pass through `settings::get::<T>`.
  // Serde-invalid values return 500 `internal_error`, such as floats for strings or booleans and missing fields.
  // Unrecognized keys are ignored.
  test("stored settings read as serde read them", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([]);
    await state.attachDb(await temp.connect());
    const pool = state.db().sql;
    const raw = (key: string, json: string) =>
      pool.unsafe(
        "INSERT INTO omz.settings (key, value) VALUES ($1, $2::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
        [key, json],
      );
    try {
      expect(await workspace(state)).toBeNull();
      await raw("tasks.workspace", '{"engine": "http://kaneo", "id": "w1", "other": 1}');
      expect(await workspace(state)).toBe("w1");
      await raw("tasks.workspace", '{"engine": "http://kaneo", "id": 1.0}');
      expect(status(await workspace(state).catch((e: unknown) => e))).toBe(500);
      await raw("tasks.workspace", '{"engine": "http://kaneo", "id": 12345678901234567890}');
      expect(status(await workspace(state).catch((e: unknown) => e))).toBe(500);
      await raw("tasks.workspace", '{"engine": "http://kaneo"}');
      expect(status(await workspace(state).catch((e: unknown) => e))).toBe(500);

      // The endpoint: `managed` is a bool, so a stored 1.0 is refused before any call to the engine.
      await raw(ENDPOINT_SETTING, '{"url": "http://127.0.0.1:9", "origin": "http://o", "managed": 1.0}');
      expect(status(await connect(state).catch((e: unknown) => e))).toBe(500);
      await raw(ENDPOINT_SETTING, '{"url": "http://127.0.0.1:9", "origin": "http://o"}');
      expect(status(await connect(state).catch((e: unknown) => e))).toBe(500);

      // `tasks.hook_url` is a `String`: kept as stored; a number is refused.
      await settings.set(pool, HOOK_URL_SETTING, "https://hooks.example.com/x");
      expect(await hookUrl(state)).toBe("https://hooks.example.com/x");
      await raw(HOOK_URL_SETTING, "1.0");
      expect(status(await hookUrl(state).catch((e: unknown) => e))).toBe(500);
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });

  // The endpoint is read once per server state and kept until the module writes it again.
  test("a kept setting is read again once the module writes it", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([]);
    await state.attachDb(await temp.connect());
    const pool = state.db().sql;
    try {
      expect(await keptSetting(state, ENDPOINT_SETTING, EndpointSchema)).toBeUndefined();
      // Unset is not kept: the first write is seen at once.
      await settings.set(pool, ENDPOINT_SETTING, at("http://127.0.0.1:1"));
      expect((await keptSetting(state, ENDPOINT_SETTING, EndpointSchema))?.url).toBe("http://127.0.0.1:1");
      // A write the module does not make is not seen until it forgets the value.
      await settings.set(pool, ENDPOINT_SETTING, at("http://127.0.0.1:2"));
      expect((await keptSetting(state, ENDPOINT_SETTING, EndpointSchema))?.url).toBe("http://127.0.0.1:1");
      forgetSetting(state, ENDPOINT_SETTING);
      expect((await keptSetting(state, ENDPOINT_SETTING, EndpointSchema))?.url).toBe("http://127.0.0.1:2");
      // An adopted engine or a restore forgets every kept value.
      await settings.set(pool, ENDPOINT_SETTING, at("http://127.0.0.1:3"));
      forgetSession();
      expect((await keptSetting(state, ENDPOINT_SETTING, EndpointSchema))?.url).toBe("http://127.0.0.1:3");
      // Each server state keeps its own.
      const other = testState([]);
      const second = await TempDb.create();
      if (second === null) return;
      try {
        await other.attachDb(await second.connect());
        expect(await keptSetting(other, ENDPOINT_SETTING, EndpointSchema)).toBeUndefined();
      } finally {
        await other.db().close();
        await second.drop();
      }
    } finally {
      await state.db().close();
      await temp.drop();
    }
    // Two new databases take a while on a busy machine.
  }, 30_000);
});
