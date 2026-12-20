import { describe, expect, test } from "bun:test";

import { expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";
import { spec } from "./index.ts";
import { routes } from "./api.ts";
import { testState } from "../../core/testing.ts";

describe("openapi", () => {
  test("openapi fragment", () => expectOpenApiMatchesGolden(spec()));

  test("every operation has a route and every api route an operation", () => {
    const documented = Object.entries(spec().openapi().paths ?? {})
      .flatMap(([path, item]) => Object.keys(item as object).map((method) => `${method.toUpperCase()} ${path}`))
      .toSorted();
    const served = routes(testState([spec()]))
      .routes.filter((route) => route.path.startsWith("/api/v1/passwords"))
      .map((route) => `${route.method} ${route.path.replaceAll(/:(\w+)/g, "{$1}")}`)
      .toSorted();
    expect(served).toEqual(documented);
  });
});
