// Port of the tests in crates/omz-tasks/src/kaneo.rs.

import { describe, expect, test } from "bun:test";

import { Hono } from "hono";

import { HttpClient, OmzError } from "../../core/index.ts";
import { answer, Call, isUnauthorized, Kaneo, refused, statusText, whileConnected } from "./kaneo.ts";
import { asF64, asI64, get } from "./model.ts";

describe("kaneo", () => {
  test("calls build their path, query and body", () => {
    const call = Call.put(["task", "status", "t/1"], { status: "done" }).query("a", "1").what("task");
    expect(call.method).toBe("PUT");
    expect(call.path).toEqual(["task", "status", "t/1"]);
    expect(call.pairList).toEqual([["a", "1"]]);
    expect(call.body).toEqual({ status: "done" });
    expect(call.notFound).toBe("task");
    const made: [Call, string][] = [
      [Call.get(["x"]), "GET"],
      [Call.delete(["x"]), "DELETE"],
      [Call.post(["x"], 1), "POST"],
      [Call.patch(["x"], 1), "PATCH"],
    ];
    for (const [one, method] of made) {
      expect(one.method).toBe(method as Call["method"]);
    }
    expect(Call.get([]).notFound).toBe("task item");
  });

  test("urls sit under the api with each part encoded", () => {
    const kaneo = new Kaneo(new HttpClient({}), "http://127.0.0.1:8480/?x=1", "http://o.test/");
    expect(kaneo.origin).toBe("http://o.test");
    expect(kaneo.root()).toBe("http://127.0.0.1:8480");
    expect(kaneo.url(["task", "a/b c"])).toBe("http://127.0.0.1:8480/api/task/a%2Fb%20c");
    const nested = new Kaneo(new HttpClient({}), "https://h.test/engine/", "o");
    expect(nested.root()).toBe("https://h.test/engine");
    for (const bad of ["not a url", "mailto:x@y.z", "ftp://h.test/"]) {
      expect(() => new Kaneo(new HttpClient({}), bad, "o"), bad).toThrow(OmzError);
    }
  });

  test("refusals map to omz errors", () => {
    const body = { message: "nope", code: "X" };
    const cases: [number, number, string][] = [
      [400, 400, "tasks_rejected"],
      [422, 400, "tasks_rejected"],
      [401, 502, "tasks_engine_unauthorized"],
      [403, 403, "tasks_forbidden"],
      [404, 404, "not_found"],
      [409, 409, "tasks_conflict"],
      [429, 429, "tasks_rate_limited"],
      [500, 502, "tasks_engine_error"],
    ];
    for (const [status, http, code] of cases) {
      const error = refused(status, body, "task");
      expect(error.status(), `${status}`).toBe(http);
      expect(error.body().error.code, `${status}`).toBe(code);
      expect(isUnauthorized(error)).toBe(status === 401);
    }
    const plain = refused(400, "text", "task");
    expect(plain.kind).toBe("bad_request");
    expect(plain.message).toBe('"text"');
  });

  test("engine calls made by a handler stop when its client goes away", async () => {
    // An engine that never answers, and tells when a request it holds is dropped.
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let dropped!: () => void;
    const gone = new Promise<void>((resolve) => {
      dropped = resolve;
    });
    const engine = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        request.signal.addEventListener("abort", () => dropped(), { once: true });
        arrived();
        return new Promise<Response>(() => undefined);
      },
    });
    try {
      const kaneo = new Kaneo(new HttpClient({}), `http://127.0.0.1:${engine.port}`, "http://app.invalid");
      const app = new Hono();
      // As `routes` runs every handler.
      app.get("/api/v1/tasks/x", (c) =>
        whileConnected(c.req.raw.signal, async () => c.json(await kaneo.run(Call.get(["task", "t1"]), "key"))),
      );
      const client = new AbortController();
      const answered = Promise.resolve(app.request("/api/v1/tasks/x", { signal: client.signal })).then(
        () => "answered",
        () => "failed",
      );
      await reached;
      client.abort();
      await gone;
      // The engine saw the call dropped at once, not after its 30 s timeout, and the handler ended.
      expect(["answered", "failed"]).toContain(await answered);
    } finally {
      engine.stop(true);
    }
  });

  // Not a Rust test: answers read as `serde_json::from_slice::<Value>`, then field by field as `Value` does.
  test("answers keep serde_json's numbers and fall back to the text", async () => {
    const body = await answer(
      new Response('{"number": 12345678901234567890, "big": 9007199254740993, "position": 1.0, "n": 7}'),
      "task",
    );
    // `as_i64`: past i64 none, past 2^53 exact, a float never.
    expect(asI64(get(body, "number"))).toBeNull();
    expect(asI64(get(body, "big"))).toBe(9007199254740993n);
    expect(asI64(get(body, "position"))).toBeNull();
    expect(asI64(get(body, "n"))).toBe(7);
    expect(asF64(get(body, "position"))).toBe(1);
    expect(await answer(new Response(""), "task")).toBeNull();
    // Not JSON (a duplicate key is fine; a lone surrogate is not): the bytes as text.
    expect(await answer(new Response('{"a": "\\ud800"}'), "task")).toBe('{"a": "\\ud800"}');
    expect(await answer(new Response("not json"), "task")).toBe("not json");
    // `String::from_utf8_lossy` keeps a leading BOM.
    expect(await answer(new Response("\ufeffnot json"), "task")).toBe("\ufeffnot json");
    const refusal = await answer(new Response('{"message": "no"}', { status: 400 }), "task").catch((e: unknown) => e);
    expect((refusal as OmzError).status()).toBe(400);
  });

  test("status lines carry node:http's reason phrase, and Rust's text for a code without one", () => {
    expect(statusText(503)).toBe("503 Service Unavailable");
    expect(statusText(422)).toBe("422 Unprocessable Entity");
    expect(statusText(599)).toBe("599 <unknown status code>");
  });
});
