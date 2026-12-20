// Axum drops a handler's future when its client disconnects. That stops its ERP call, command, or wait.
// These tests check that behavior and confirm detached work continues.

import { afterEach, describe, expect, spyOn, test } from "bun:test";

import "./test-support.ts";

import { Hono } from "hono";

import { Actor, Config, type OmzEnv } from "../../core/index.ts";
import { Runtime } from "../../lib/runtime/index.ts";
import { ERP } from "./backup.ts";
import { detached, requestSignal, sleep, withRequestSignal, within } from "./cancel.ts";
import { Frappe } from "./frappe.ts";
import { routes, spec } from "./index.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../core/testing.ts";
import { Place } from "./service.ts";
import { seal, secretsGenerate, update } from "./store.ts";

let stops: Array<() => void> = [];

afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
});

/** An upstream ERP that never answers, and tells when a caller's request to it went away. */
function silentErp(): { url: string; arrived: Promise<void>; gone: Promise<void> } {
  let arrived!: () => void;
  let gone!: () => void;
  const arrival = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const goneAway = new Promise<void>((resolve) => {
    gone = resolve;
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      arrived();
      request.signal.addEventListener("abort", () => gone(), { once: true });
      return new Promise<Response>(() => undefined);
    },
  });
  stops.push(() => void server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, arrived: arrival, gone: goneAway };
}

function within5s<T>(work: Promise<T>): Promise<T | "late"> {
  return Promise.race([work, Bun.sleep(5_000).then(() => "late" as const)]);
}

describe("a request that goes away", () => {
  test("the ERP's router runs its handlers inside the request's signal", () => {
    const app = routes(testState([spec()]));
    expect(app.routes.some((route) => route.method === "ALL" && route.path === "/api/v1/erp/*")).toBe(true);
  });

  test("cancels the Frappe call it waits on", async () => {
    const erp = silentErp();
    const app = new Hono<OmzEnv>();
    app.use("*", withRequestSignal);
    app.onError((_error, c) => c.text("gone", 500));
    app.get("/call", async (c) => c.json(await new Frappe(erp.url, "key:secret").call("omz_bridge.api.info", {})));
    const client = new AbortController();
    const answer = Promise.resolve(app.request(new Request("http://erp.test/call", { signal: client.signal })));
    await erp.arrived;
    client.abort();
    expect(await within5s(erp.gone)).toBeUndefined();
    await answer;
  });

  test("a client that left is not logged by the ERP's error handler", async () => {
    const erp = silentErp();
    // The module's own router, so its `onError` answers the ERP error the abandoned Frappe call throws.
    const app = routes(testState([spec()]));
    app.get("/api/v1/erp/test-call", async (c) => c.json(await new Frappe(erp.url, "key:secret").call("omz_bridge.api.info", {})));
    const client = new AbortController();
    let log = "";
    const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      log += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array);
      return true;
    });
    let answered: unknown;
    try {
      const answer = Promise.resolve(app.request(new Request("http://erp.test/api/v1/erp/test-call", { signal: client.signal })));
      await erp.arrived;
      client.abort();
      answered = await within5s(answer);
    } finally {
      spy.mockRestore();
    }
    expect(answered instanceof Response).toBe(true);
    // axum dropped the handler of a client that left: no `cannot reach the ERP`, no `request failed`.
    expect(log).toBe("");
  });

  test("kills the command it runs in the ERP's pod", async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const place = new Place(Config.default());
    Object.assign(place, {
      runtime: {
        exec: (_target: unknown, _argv: unknown, _input: unknown, options: { signal?: AbortSignal } = {}) => {
          seen.push(options.signal);
          return new Promise((_resolve, reject) => {
            options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
          });
        },
      },
    });
    const client = new AbortController();
    const running = within(client.signal, () => place.exec(["omz-erp", "job-status", "x"], null));
    client.abort(new Error("gone"));
    expect(await within5s(running.catch(() => "killed"))).toBe("killed");
    expect(seen[0]?.aborted).toBe(true);
  });

  test("stops the wait between polls", async () => {
    const client = new AbortController();
    const waiting = within(client.signal, () => sleep(60_000));
    client.abort(new Error("gone"));
    expect(await within5s(waiting.catch((error: unknown) => (error as Error).message))).toBe("gone");
  });

  test("leaves detached work running", () => {
    const client = new AbortController();
    client.abort();
    expect(within(client.signal, () => requestSignal())).toBe(client.signal);
    expect(within(client.signal, () => detached(() => requestSignal()))).toBeUndefined();
  });

  test("every runtime call a handler makes carries its request's signal", async () => {
    const seen = new Map<string, AbortSignal | undefined>();
    const record =
      (name: string, result: unknown) =>
      (...args: unknown[]): Promise<unknown> => {
        const options = args.at(-1) as { signal?: AbortSignal } | undefined;
        seen.set(name, options?.signal);
        return Promise.resolve(result);
      };
    const place = new Place(Config.default());
    Object.assign(place, {
      runtime: {
        ensure: record("ensure", "Kept"),
        stop: record("stop", undefined),
        remove: record("remove", undefined),
        health: record("health", "Ready"),
        ensureImage: record("ensureImage", "Present"),
        logs: record("logs", ""),
      },
    });
    const secrets = secretsGenerate();
    const client = new AbortController();
    await within(client.signal, async () => {
      await place.up(secrets);
      await place.down(secrets);
      await place.remove(secrets);
      await place.health(secrets);
      await place.pull(secrets);
      await place.logs("backend", 5);
    });
    expect([...seen.keys()].toSorted()).toEqual(["ensure", "ensureImage", "health", "logs", "remove", "stop"]);
    for (const signal of seen.values()) expect(signal).toBe(client.signal);
    // Work spawned apart from the request runs without it.
    seen.clear();
    await within(client.signal, () => detached(() => place.up(secrets)));
    expect(seen.get("ensure")).toBeUndefined();
    expect(seen.has("ensure")).toBe(true);
  });

  test("stops reading the admin log", async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const runtime = spyOn(Runtime, "fromConfig").mockImplementation(
      () => ({ logs: hangingCall(seen) }) as unknown as ReturnType<typeof Runtime.fromConfig>,
    );
    stops.push(() => runtime.mockRestore());
    const app = moduleApp(testState([spec()], { authenticator: fixedAuthenticator(Actor.localRoot()) }));
    const client = new AbortController();
    const answer = Promise.resolve(
      app.request(new Request("http://erp.test/api/v1/erp/admin/logs?process=worker&lines=5", { signal: client.signal })),
    );
    let log = "";
    const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      log += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array);
      return true;
    });
    try {
      await until(() => seen.length > 0);
      expect(seen[0]?.aborted).toBe(false);
      client.abort(new Error("gone"));
      expect(seen[0]?.aborted).toBe(true);
      expect((await within5s(answer)) === "late").toBe(false);
    } finally {
      spy.mockRestore();
    }
    // axum dropped the handler of a client that left: no `request failed` line.
    expect(log).not.toContain("request failed");
  });

  test("the services engine passes its caller's signal to the log read", async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const runtime = spyOn(Runtime, "fromConfig").mockImplementation(
      () => ({ logs: hangingCall(seen) }) as unknown as ReturnType<typeof Runtime.fromConfig>,
    );
    stops.push(() => runtime.mockRestore());
    const client = new AbortController();
    const reading = ERP.logs(testState([spec()]), 10, { signal: client.signal });
    client.abort(new Error("gone"));
    expect(await within5s(reading.catch((error: unknown) => (error as Error).message))).toBe("gone");
    expect(seen[0]).toBe(client.signal);
  });

  test("the services engine's start stops with its caller", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([spec()]);
    await state.attachDb(await temp.connect());
    try {
      const sealed = await seal(state, secretsGenerate());
      await update(state, (engine) => {
        engine.phase = "installed";
        engine.secrets = sealed;
      });
      const seen: Array<AbortSignal | undefined> = [];
      const exec = hangingCall(seen);
      const runtime = spyOn(Runtime, "fromConfig").mockImplementation(
        () =>
          ({
            ensure: () => Promise.resolve(),
            rollout: () => Promise.resolve({ kind: "Done" }),
            exec: (_target: unknown, _argv: unknown, _input: unknown, options: { signal?: AbortSignal } = {}) =>
              exec(_target, 0, options),
          }) as unknown as ReturnType<typeof Runtime.fromConfig>,
      );
      stops.push(() => runtime.mockRestore());
      const client = new AbortController();
      const starting = ERP.start(state, { signal: client.signal });
      await until(() => seen.length > 0);
      client.abort(new Error("gone"));
      expect(await within5s(starting.catch((error: unknown) => (error as Error).message))).toBe("gone");
      expect(seen[0]?.aborted).toBe(true);
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });
});

/** A runtime call that never ends on its own and rejects with the reason when its signal aborts. */
function hangingCall(seen: Array<AbortSignal | undefined>) {
  return (_target: unknown, _lines: unknown, options: { signal?: AbortSignal } = {}): Promise<never> => {
    seen.push(options.signal);
    return new Promise<never>((_resolve, reject) => {
      options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
    });
  };
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(5);
  }
}
