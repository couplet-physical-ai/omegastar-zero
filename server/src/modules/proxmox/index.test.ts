import { describe, expect, test } from "bun:test";

import { AppState, VERSION } from "../../core/index.ts";
import { expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";
import { testState } from "../../core/testing.ts";
import { installMocks } from "./test-mocks.ts";

await installMocks();
const { openapi, spec } = await import("./index.ts");

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

/** Routes Rust served without an operation in the document: none in this module (`proxmox.events` has one). */
const UNDOCUMENTED: readonly string[] = [];

describe("proxmox openapi", () => {
  test("openapi fragment", () => expectOpenApiMatchesGolden(spec()));

  test("the fragment carries the server's version and each call is a copy of its own", () => {
    const served = openapi();
    expect(served.info.version).toBe(VERSION);
    expect(spec().openapi()).toEqual(served);
    expect(spec().openapi()).not.toBe(served);
  });

  test("every operation has a route and every route has an operation", () => {
    const state: AppState = testState([]);
    const app = spec().routes(state);
    const routes = new Set(
      app.routes
        .filter((r) => r.method !== "ALL")
        .map((r) => `${r.method} ${r.path.replace(/:([A-Za-z_]+)/g, "{$1}")}`),
    );
    const operations = new Set<string>();
    for (const [path, item] of Object.entries(spec().openapi().paths as Record<string, Record<string, unknown>>)) {
      for (const method of Object.keys(item)) {
        if (METHODS.includes(method)) operations.add(`${method.toUpperCase()} ${path}`);
      }
    }
    expect([...operations].filter((op) => !routes.has(op)).toSorted()).toEqual([]);
    expect([...routes].filter((r) => !operations.has(r) && !UNDOCUMENTED.includes(r)).toSorted()).toEqual([]);
    expect(operations.size).toBe(19);
  });
});
