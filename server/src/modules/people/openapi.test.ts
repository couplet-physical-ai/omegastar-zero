import { expect, test } from "bun:test";

import { ADDED_SINCE_V025, expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";
import { spec } from "./index.ts";

test("openapi fragment", () => expectOpenApiMatchesGolden(spec()));

test("the 0.3.0 additions are named and are in the document", () => {
  type Operation = { parameters?: { name: string; in: string; required?: boolean }[]; responses: Record<string, unknown> };
  const paths = spec().openapi().paths as Record<string, Record<string, Operation>>;
  const op = (key: string) => {
    const [method = "", path = ""] = key.split(" ");
    return paths[path]?.[method.toLowerCase()];
  };
  const added = ADDED_SINCE_V025.people;
  expect(added?.parameters).toEqual({ "DELETE /api/v1/people/{id}": ["receiver"] });
  expect(added?.responses).toEqual({ "DELETE /api/v1/people/{id}": ["400", "502"] });
  const remove = op("DELETE /api/v1/people/{id}");
  // An added parameter is optional, so a v0.2.5 caller is answered as before.
  expect(remove?.parameters?.find((one) => one.name === "receiver")).toMatchObject({ in: "query", required: false });
  expect(Object.keys(remove?.responses ?? {})).toEqual(expect.arrayContaining(["400", "502"]));
});
