// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import "./test-support.ts";

import { describe, expect, test } from "bun:test";

import { VERSION } from "../../core/index.ts";
import { expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";
import { testState } from "../../core/testing.ts";

const { allRoutes, spec } = await import("./index.ts");

// Route checks use the operation table in coverage.test.ts.

describe("index", () => {
  test("the module is sign", () => {
    const module = spec();
    expect([module.id, module.name]).toEqual(["sign", "Sign"]);
    expect(module.defaultEnabled).toBe(true);
    expect(allRoutes(testState([module])).routes.length).toBeGreaterThan(0);
  });

  test("the API document carries this build's version", () => {
    expect(spec().openapi().info.version).toBe(VERSION);
  });

  test("openapi fragment", () => expectOpenApiMatchesGolden(spec()));
});
