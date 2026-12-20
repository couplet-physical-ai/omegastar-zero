import { describe, expect, test } from "bun:test";

import { asked } from "../../versions/query_harness.ts";
import { exportQuery } from "./query.ts";

describe("export query", () => {
  test("exports read as Query<ExportQuery>", async () => {
    expect(await asked(exportQuery, "")).toEqual([200, { format: null, children: null }]);
    expect(await asked(exportQuery, "format=zip&children=false&x=y")).toEqual([200, { format: "zip", children: false }]);
    expect(await asked(exportQuery, "format=pdf")).toEqual([400, "bad_request"]);
    expect(await asked(exportQuery, "children=TRUE")).toEqual([400, "bad_request"]);
  });

  test("repeated export keys are refused as serde refuses them", async () => {
    expect(await asked(exportQuery, "format=zip&format=html")).toEqual([400, "bad_request"]);
    expect(await asked(exportQuery, "children=true&children=true")).toEqual([400, "bad_request"]);
  });
});
