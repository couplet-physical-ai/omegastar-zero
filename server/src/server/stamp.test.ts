import { describe, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { Hono } from "hono";

import { emptyOpenApi, OmzError, setupAuthenticator, VERSION } from "../core/index.ts";

// Sibling modules other threads write; stubbed only while their files are missing.
const missing = (path: string): boolean => !existsSync(new URL(path, import.meta.url));
if (missing("../lib/update/index.ts")) {
  mock.module("../lib/update/index.ts", () => ({ CURRENT: VERSION, VERSION_HEADER: "x-omz-version" }));
}
if (missing("../modules/mcp/index.ts")) {
  mock.module("../modules/mcp/index.ts", () => ({ routes: () => new Hono(), openapi: () => Promise.resolve(emptyOpenApi()) }));
}
if (missing("../modules/identity/index.ts")) {
  mock.module("../modules/identity/index.ts", () => ({
    authenticator: () => setupAuthenticator,
    membership: () => () => Promise.resolve({ email: "", groups: [] }),
  }));
}
if (missing("../modules/services/index.ts")) {
  mock.module("../modules/services/index.ts", () => ({
    proxy: () => Promise.resolve(OmzError.notFound("route").toResponse()),
    modules: () => Promise.resolve([]),
    isService: () => Promise.resolve(false),
    setState: () => Promise.reject(OmzError.notFound("module")),
  }));
}
if (missing("../modules/setup/index.ts")) {
  mock.module("../modules/setup/index.ts", () => ({
    localAdmin: { actor: () => undefined, rotate: () => {}, read: () => "" },
  }));
}

const { stamp } = await import("./router.ts");

describe("stamp", () => {
  test("every answer carries the version and pages are revalidated", async () => {
    const app = new Hono()
      .use("*", stamp)
      .get("/page", (c) => c.html("<html></html>"))
      .get("/data", (c) => c.text("text"))
      .get("/cached", (c) => c.html("<html></html>", 200, { "cache-control": "max-age=60" }));
    const page = await app.request("/page");
    expect(page.headers.get("x-omz-version")).toBe(VERSION);
    expect(page.headers.get("cache-control")).toBe("no-cache");
    const data = await app.request("/data");
    expect(data.headers.get("x-omz-version")).toBe(VERSION);
    expect(data.headers.get("cache-control")).toBeNull();
    const cached = await app.request("/cached");
    expect(cached.headers.get("cache-control")).toBe("max-age=60");
  });

  test("answers with immutable headers are stamped too", async () => {
    const app = new Hono().use("*", stamp).get("/moved", () => Response.redirect("http://localhost/elsewhere", 307));
    const moved = await app.request("/moved");
    expect(moved.status).toBe(307);
    expect(moved.headers.get("x-omz-version")).toBe(VERSION);
  });
});
