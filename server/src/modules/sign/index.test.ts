// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import "./test-support.ts";

import { describe, expect, test } from "bun:test";

import { VERSION } from "../../core/index.ts";
import { ADDED_SINCE_V025, expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";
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

  // v0.3.0 adds the NDA paths and schemas and Waiting for you (`ADDED_SINCE_V025`); without exactly those, the fragment is v0.2.5's.
  test("openapi fragment: v0.2.5's and the NDA and Waiting for you additions only", () => {
    expectOpenApiMatchesGolden(spec());
    const doc = spec().openapi() as { paths: Record<string, unknown>; components: { schemas: Record<string, unknown> } };
    const added = ADDED_SINCE_V025.sign;
    expect(added?.properties).toBeUndefined();
    expect(added?.paths?.length).toBe(8);
    expect(added?.schemas?.length).toBe(16);
    for (const path of added?.paths ?? []) expect(doc.paths[path], path).toBeDefined();
    for (const name of added?.schemas ?? []) expect(doc.components.schemas[name], name).toBeDefined();
    const ndaOperations = Object.entries(doc.paths)
      .filter(([path]) => added?.paths?.includes(path))
      .flatMap(([, item]) => Object.values(item as Record<string, { operationId: string }>).map((op) => op.operationId));
    expect(ndaOperations.toSorted()).toEqual([...ndaOperations.filter((id) => id.startsWith("sign.nda_")), "sign.waiting_list"].toSorted());
    expect(ndaOperations.filter((id) => id.startsWith("sign.nda_")).length).toBe(11);
  });
});
