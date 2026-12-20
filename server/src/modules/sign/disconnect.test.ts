// When a client disconnects, axum drops the handler future and cancels its engine calls, readiness wait and sign-up.
// Installation work spawned by Rust keeps running. This test does not cover it.

// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import { personApp } from "./test-support.ts";

import { describe, expect, spyOn, test } from "bun:test";

import { Actor, HttpClient, OmzError, settings } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../core/testing.ts";
import type { State } from "./engine.ts";

const { Documenso } = await import("./documenso.ts");
const { stateDefault, waitReady } = await import("./engine.ts");
const { signUp } = await import("./people.ts");

/** A server that answers nothing until its client goes away, and counts what it saw. */
function hangingServer() {
  const seen = { started: 0, aborted: 0, paths: [] as string[] };
  const { promise: first, resolve: arrived } = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      seen.started += 1;
      seen.paths.push(new URL(request.url).pathname);
      arrived();
      return new Promise<Response>((resolve) => {
        request.signal.addEventListener("abort", () => {
          seen.aborted += 1;
          resolve(new Response("gone"));
        });
      });
    },
  });
  return { server, seen, first, addr: `127.0.0.1:${server.port}`, base: `http://127.0.0.1:${server.port}` };
}

/** Waits up to `ms` for `check` to hold. */
async function until(check: () => boolean, ms = 5000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) return false;
    await Bun.sleep(10);
  }
  return true;
}

describe("client disconnect", () => {
  test("an engine call stops when the request it serves goes away", async () => {
    const upstream = hangingServer();
    try {
      const gone = new AbortController();
      const client = new Documenso(new HttpClient({}), upstream.base, "tok", gone.signal);
      const call = client.get<unknown>("/document", [["page", "1"]]);
      call.catch(() => {});
      await upstream.first;
      gone.abort();
      const failure = await call.then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(OmzError);
      expect((failure as OmzError).body().error.code).toBe("sign_engine");
      expect(await until(() => upstream.seen.aborted === 1)).toBe(true);
    } finally {
      upstream.server.stop(true);
    }
  });

  test("an engine call without a request keeps going", async () => {
    let answered = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await Bun.sleep(50);
        answered += 1;
        return new Response(`{"count":1.0}`);
      },
    });
    try {
      const client = new Documenso(new HttpClient({}), `http://127.0.0.1:${server.port}`, "tok");
      expect(await client.get<unknown>("/document", [])).toBeDefined();
      expect(answered).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("the wait for the engine stops when the request goes away", async () => {
    const upstream = hangingServer();
    try {
      const state: State = { ...stateDefault(), phase: "installed", enabled: true, upstream: upstream.addr };
      const gone = new AbortController();
      const waiting = waitReady(testState([]), state, gone.signal);
      waiting.catch(() => {});
      await upstream.first;
      gone.abort();
      const failure = await waiting.then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).not.toBeNull();
      expect(await until(() => upstream.seen.aborted === 1)).toBe(true);
      // No health check after the abort: the wait is over.
      await Bun.sleep(100);
      expect(upstream.seen.started).toBe(1);
    } finally {
      upstream.server.stop(true);
    }
  });

  test("the wait between health checks stops when the request goes away", async () => {
    let checks = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        checks += 1;
        return new Response("starting", { status: 503 });
      },
    });
    try {
      const state: State = { ...stateDefault(), phase: "installed", enabled: true, upstream: `127.0.0.1:${server.port}` };
      const gone = new AbortController();
      const started = Date.now();
      const waiting = waitReady(testState([]), state, gone.signal);
      waiting.catch(() => {});
      expect(await until(() => checks === 1)).toBe(true);
      gone.abort();
      const failure = await waiting.then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).not.toBeNull();
      // Well before the 3 s pause between checks ends.
      expect(Date.now() - started).toBeLessThan(2500);
      await Bun.sleep(100);
      expect(checks).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("the engine's sign-up stops when the request goes away", async () => {
    const upstream = hangingServer();
    try {
      const gone = new AbortController();
      const who = { person_id: "0190b7a2-6c4e-7a00-8000-000000000001", name: "Ada", email: "ada@example.com" };
      const signing = signUp(testState([]), upstream.base, "https://sign.example.com", who, who.person_id, gone.signal);
      signing.catch(() => {});
      await upstream.first;
      expect(upstream.seen.paths).toEqual(["/api/auth/email-password/signup"]);
      gone.abort();
      const failure = await signing.then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(OmzError);
      expect(await until(() => upstream.seen.aborted === 1)).toBe(true);
    } finally {
      upstream.server.stop(true);
    }
  });

  // End to end: a person's list call reaches the engine, the client goes away, the engine call is cancelled.
  test("a handler's engine call stops when its client goes away", async () => {
    const upstream = hangingServer();
    const signed = await personApp(upstream.addr);
    try {
      if (signed === null) return;
      const gone = new AbortController();
      const answer = Promise.resolve(signed.app.request(new Request("http://omz/api/v1/sign/documents", { signal: gone.signal })));
      answer.catch(() => {});
      await upstream.first;
      expect(upstream.seen.paths).toEqual(["/api/v2/document"]);
      gone.abort();
      expect(await until(() => upstream.seen.aborted === 1)).toBe(true);
      expect((await answer).status).toBe(502);
    } finally {
      upstream.server.stop(true);
      await signed?.close();
    }
  });

  test("the runtime's commands a handler runs inline stop when its client goes away", async () => {
    const { Health, Runtime } = await import("../../lib/runtime/index.ts");
    const { health, remove } = await import("./engine.ts");
    const seen: (AbortSignal | undefined)[] = [];
    // A runtime whose commands run until their signal fires, as the K3s backend kills kubectl.
    const hang = (_spec: unknown, options?: { signal?: AbortSignal | undefined }): Promise<never> => {
      seen.push(options?.signal);
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("killed")));
      });
    };
    const fake = { health: hang, remove: hang, stop: hang };
    const spy = spyOn(Runtime, "fromConfig").mockImplementation(() => fake as never);
    try {
      const state = testState([]);
      const gone = new AbortController();
      const looked = health(state, gone.signal);
      const removed = remove(state, gone.signal).then(
        () => null,
        (error: unknown) => error,
      );
      expect(await until(() => seen.length === 2)).toBe(true);
      gone.abort();
      expect(await looked).toBe(Health.Missing);
      expect(await removed).toBeInstanceOf(OmzError);
      expect(seen).toEqual([gone.signal, gone.signal]);
    } finally {
      spy.mockRestore();
    }
  });

  // Rust's `ensure_running` in `engine.rs` runs inline in admin enable and reconfigure routes and in `services.restore`.
  // A client disconnect drops the handler future and cancels `engines::serve`.
  test("the engine's start under an admin's reconfigure stops when the client goes away", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const services = await import("../services/index.ts");
    const setup = await import("../setup/index.ts");
    const { spec } = await import("./index.ts");
    const seen: (AbortSignal | undefined)[] = [];
    const spies = [
      spyOn(setup.hostnames, "register").mockImplementation((() => Promise.resolve({})) as never),
      spyOn(services.engines, "provisionDatabase").mockImplementation((() =>
        Promise.resolve(new services.engines.EngineDatabase({ name: "omz_sign", role: "omz_sign", password: "pw" }))) as never),
      spyOn(services.engines, "databaseTls").mockImplementation((() => Promise.resolve({ kind: "off" })) as never),
      spyOn(services.engines, "serverConnection").mockImplementation(
        () => new URL("postgres://omz@localhost:5432/omz?sslmode=disable"),
      ),
      spyOn(services, "secret").mockImplementation(() => Promise.resolve("kept")),
      spyOn(services, "ensureSecret").mockImplementation(() => Promise.resolve("kept")),
      // A runtime that runs until its signal fires, as the K3s backend kills kubectl.
      spyOn(services.engines, "serve").mockImplementation(((
        _runtime: unknown,
        _spec: unknown,
        _policy: unknown,
        options?: { signal?: AbortSignal | undefined },
      ) => {
        seen.push(options?.signal);
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("killed")));
        });
      }) as never),
    ];
    const state = testState([spec()], { authenticator: fixedAuthenticator(Actor.localRoot()) });
    await state.attachDb(await temp.connect());
    try {
      await settings.set(state.db().sql, "sign.engine", { ...stateDefault(), phase: "installed", enabled: true });
      const gone = new AbortController();
      const answer = Promise.resolve(
        moduleApp(state).request(
          new Request("http://omz/api/v1/sign/admin/reconfigure", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ public_url: "https://sign.example.com" }),
            signal: gone.signal,
          }),
        ),
      );
      expect(await until(() => seen.length === 1)).toBe(true);
      expect(seen[0]?.aborted).toBe(false);
      gone.abort();
      const response = await answer;
      expect(seen[0]?.aborted).toBe(true);
      expect(response.status).toBe(503);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("sign_engine_runtime");
    } finally {
      for (const spy of spies) spy.mockRestore();
      await state.db().close();
      await temp.drop();
    }
  });
});
