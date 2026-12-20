import { describe, expect, test } from "bun:test";

import { deserializeJsonText, SerdeError } from "../../core/index.ts";
import { expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";
import { testState } from "../../core/testing.ts";
import { ID, spec } from "./index.ts";
import { LayoutSchema } from "./layout.ts";

const METHODS = ["get", "put", "post", "patch", "delete"] as const;

/** `METHOD path` of every operation, with Hono's `:name` for `{name}`. */
function operations(): string[] {
  const doc = spec().openapi();
  return Object.entries(doc.paths ?? {})
    .flatMap(([path, item]) =>
      METHODS.filter((m) => (item as Record<string, unknown>)[m] !== undefined).map(
        (m) => `${m.toUpperCase()} ${path.replaceAll(/\{([^}]+)\}/g, ":$1")}`,
      ),
    )
    .toSorted();
}

describe("ui openapi", () => {
  test("openapi fragment", () => expectOpenApiMatchesGolden(spec()));

  test("every operation has a route and every /api/v1/ui route has an operation", () => {
    const app = spec().routes(testState([spec()]));
    const routes = app.routes
      .filter((r) => r.path === `/api/v1/${ID}` || r.path.startsWith(`/api/v1/${ID}/`))
      .map((r) => `${r.method} ${r.path}`)
      .toSorted();
    expect(routes).toEqual(operations());
    expect(routes.length).toBe(6);
  });

  // Registering `LayoutSchema` for the document must not change how `PUT` reads it (a copy made with `.openapi()`
  // loses core's serde metadata): the defaulted `more` stays optional, unknown fields stay refused.
  test("registering the layout schema leaves its reading unchanged", () => {
    spec().openapi();
    expect(deserializeJsonText('{"pinned":["a"]}', LayoutSchema)).toEqual({ pinned: ["a"], more: [] });
    expect(() => deserializeJsonText('{"pinned":[],"x":1}', LayoutSchema)).toThrow(SerdeError);
  });
});
