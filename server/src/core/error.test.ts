import { describe, expect, test } from "bun:test";
import net from "node:net";

import { OmzError, PoolTimedOut, RowNotFound } from "./error.ts";

async function answer(error: OmzError): Promise<[number, Record<string, any>]> {
  const response = error.toResponse();
  return [response.status, (await response.json()) as Record<string, any>];
}

const cases: [OmzError, number, string, string][] = [
  [OmzError.badRequest("invalid_cursor", "bad cursor"), 400, "invalid_cursor", "bad cursor"],
  [OmzError.unauthorized(), 401, "unauthorized", "sign-in required"],
  [OmzError.forbidden("people:write"), 403, "forbidden", "missing permission people:write"],
  [OmzError.notFound("person"), 404, "not_found", "person not found"],
  [OmzError.conflict("stale", "changed meanwhile"), 409, "stale", "changed meanwhile"],
];

const serverCases: [OmzError, number, string, string][] = [
  [OmzError.notReady(), 503, "not_ready", "the server is not set up yet"],
  [OmzError.db(new RowNotFound()), 404, "not_found", "record not found"],
  [OmzError.db(new PoolTimedOut()), 503, "db_busy", "the database is busy"],
  [OmzError.db(new Error("pool closed")), 500, "database_error", "database error"],
  [OmzError.migrate(new Error("dirty")), 500, "migration_failed", "database migration failed"],
  [OmzError.json(new SyntaxError("x")), 500, "internal_error", "JSON encoding failed"],
  [OmzError.domain(418, "brew", "short and stout", "pour"), 418, "brew", "short and stout"],
];

function closedPort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function pg(code: string): Error {
  return Object.assign(new Error("x"), { name: "PostgresError", code });
}

describe("error", () => {
  test("a service that does not answer yet is starting", async () => {
    const port = await closedPort();
    let refused: unknown;
    try {
      await fetch(`http://127.0.0.1:${port}/`);
    } catch (error) {
      refused = error;
    }
    const [status, body] = await answer(OmzError.upstream("keycloak", refused));
    expect(status).toBe(503);
    expect(body["error"]["code"]).toBe("service_starting");
    expect(body["error"]["message"]).toBe("keycloak request failed");
    let bad: unknown;
    try {
      await fetch("http://[::1");
    } catch (error) {
      bad = error;
    }
    const [badStatus, badBody] = await answer(OmzError.upstream("zulip", bad));
    expect([badStatus, badBody["error"]["code"]]).toEqual([502, "upstream_error"]);
  });

  test("every error answers with status and the error object", async () => {
    for (const [error, status, code, message] of [...cases, ...serverCases]) {
      const [gotStatus, body] = await answer(error);
      expect(gotStatus).toBe(status);
      expect(body["error"]["code"]).toBe(code);
      expect(body["error"]["message"]).toBe(message);
      expect(String(body["error"]["hint"]).length).toBeGreaterThan(0);
      expect(Object.keys(body)).toHaveLength(1);
    }
  });

  test("domain errors keep their hint", async () => {
    const [, body] = await answer(OmzError.domain(409, "x", "m", "do this"));
    expect(body["error"]["hint"]).toBe("do this");
  });

  test("invalid names the fields that failed", async () => {
    const [status, body] = await answer(OmzError.field("invalid_name", "name", "A name is required"));
    expect(status).toBe(400);
    expect(body["error"]["code"]).toBe("invalid_name");
    expect(body["error"]["message"]).toBe("A name is required");
    expect(body["error"]["fields"]).toEqual({ name: "A name is required" });
    const [, plain] = await answer(OmzError.notReady());
    expect(plain["error"]["fields"]).toBeUndefined();
  });

  test("postgres errors map by SQLSTATE", async () => {
    expect(OmzError.from(pg("23505")).status()).toBe(409);
    expect(OmzError.from(pg("23505")).body().error.code).toBe("already_exists");
    expect(OmzError.from(pg("23503")).status()).toBe(422);
    expect(OmzError.from(pg("23503")).body().error.code).toBe("invalid_reference");
    expect(OmzError.from(pg("55P03")).body().error.code).toBe("db_busy");
    expect(OmzError.from(pg("42P01")).body().error.code).toBe("database_error");
    expect(OmzError.from(new Error("boom")).body().error.code).toBe("internal_error");
  });
});
