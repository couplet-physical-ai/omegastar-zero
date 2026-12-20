import { expect, test } from "bun:test";

import { ADDED_SINCE_V025, MODULES_ADDED_SINCE_V025, withoutAdditions } from "../../core/openapi-testing.ts";
import { spec } from "./index.ts";

type Doc = { paths: Record<string, unknown>; components?: { schemas?: Record<string, unknown> }; tags?: { name: string }[] };

test("the whole document is named as a 0.3.0 addition", () => {
  expect(MODULES_ADDED_SINCE_V025).toContain("drive");
  const doc = spec().openapi() as Doc;
  expect(ADDED_SINCE_V025.drive?.paths).toEqual(Object.keys(doc.paths).toSorted());
  expect(ADDED_SINCE_V025.drive?.schemas).toEqual(Object.keys(doc.components?.schemas ?? {}).toSorted());
  expect(ADDED_SINCE_V025.drive?.tags).toEqual((doc.tags ?? []).map((tag) => tag.name));
  const left = withoutAdditions(spec().openapi(), "drive") as Doc;
  expect(Object.keys(left.paths)).toEqual([]);
  expect(Object.keys(left.components?.schemas ?? {})).toEqual([]);
  expect(left.tags ?? []).toEqual([]);
});
