import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { decodeCursor, json, OmzError, type OmzEnv, onError, queryParams } from "../../core/index.ts";
import { RecentFilter, TimeUuidKey } from "./recent.ts";

const ID = "0190a0e0-0000-7000-8000-000000000001";
const cursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

const at = (text: string) => decodeCursor(cursor([text, ID]), TimeUuidKey)[0];

/** The error code `f` throws, or "ok". */
function code(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    if (e instanceof OmzError) return e.body().error.code;
    throw e;
  }
  return "ok";
}

describe("recent request shapes", () => {
  test("the recent filter reads Option<String> and Option<bool> fields", async () => {
    const app = new Hono<OmzEnv>();
    app.onError(onError);
    app.get("/recent", (c) => json(c, queryParams(c, RecentFilter)));
    // Rejections outside /api/ are plain text in the library's wording: only the status is checked.
    const read = async (path: string): Promise<[number, string]> => {
      const res = await app.request(path);
      const text = await res.text();
      return [res.status, res.status === 200 ? text : "refused"];
    };
    expect(await read("/recent")).toEqual([200, '{"space":null,"edited":null}']);
    expect(await read("/recent?space=ENG&edited=true")).toEqual([200, '{"space":"ENG","edited":true}']);
    expect(await read("/recent?edited=TRUE")).toEqual([400, "refused"]);
    expect(await read("/recent?space=A&space=B")).toEqual([400, "refused"]);
  });

  test("cursor times are bound as sqlx binds a DateTime<Utc>", () => {
    expect(at("2026-12-19T10:00:00.123456Z")).toBe("2026-12-19T10:00:00.123456Z");
    expect(at("2026-12-19T10:00:00Z")).toBe("2026-12-19T10:00:00Z");
    // Finer digits are truncated toward 2000-01-01, PostgreSQL's epoch.
    expect(at("2026-12-19T10:00:00.123456789Z")).toBe("2026-12-19T10:00:00.123456Z");
    expect(at("1999-12-31T23:59:59.9999999Z")).toBe("2000-01-01T00:00:00Z");
    // Offsets, a lower-case t/z, a space separator and UTC are read as chrono reads them.
    expect(at("2026-12-19t10:00:00+02:00")).toBe("2026-12-19T08:00:00Z");
    expect(at("2024-02-29T00:00:00-0130")).toBe("2024-02-29T01:30:00Z");
    expect(at("2026-12-19 10:00:00 UTC")).toBe("2026-12-19T10:00:00Z");
    for (const bad of ["2026-02-30T00:00:00Z", "2026-01-01T24:00:00Z", "yesterday"]) {
      expect([bad, code(() => at(bad))]).toEqual([bad, "invalid_cursor"]);
    }
  });

  test("a (time, uuid) cursor key is a two-element tuple", () => {
    expect(decodeCursor(cursor(["2026-12-19T10:00:00Z", "0190A0E0000070008000000000000001"]), TimeUuidKey)).toEqual([
      "2026-12-19T10:00:00Z",
      ID,
    ]);
    for (const bad of ["2026-12-19T10:00:00Z", ["2026-12-19T10:00:00Z"], ["2026-12-19T10:00:00Z", ID, 1], [1, ID]]) {
      expect([bad, code(() => decodeCursor(cursor(bad), TimeUuidKey))]).toEqual([bad, "invalid_cursor"]);
    }
  });
});
