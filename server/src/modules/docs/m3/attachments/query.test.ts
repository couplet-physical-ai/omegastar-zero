import { describe, expect, test } from "bun:test";

import { asked } from "../../versions/query_harness.ts";
import { ContentQuery } from "./query.ts";

describe("attachments query", () => {
  test("download defaults to false and reads as a bool", async () => {
    expect(await asked(ContentQuery.fromQuery, "")).toEqual([200, { download: false }]);
    expect(await asked(ContentQuery.fromQuery, "download=true")).toEqual([200, { download: true }]);
    expect(await asked(ContentQuery.fromQuery, "download=false&other=1")).toEqual([200, { download: false }]);
    expect(await asked(ContentQuery.fromQuery, "download=yes")).toEqual([400, "bad_request"]);
    expect(await asked(ContentQuery.fromQuery, "download=")).toEqual([400, "bad_request"]);
  });

  test("a repeated download is refused as serde refuses it", async () => {
    expect(await asked(ContentQuery.fromQuery, "download=true&download=true")).toEqual([400, "bad_request"]);
  });
});
