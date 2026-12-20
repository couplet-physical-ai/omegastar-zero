// Not in the Rust: the request structs' serde rules (Option, default, deny_unknown_fields) held by their schemas,
// read through core's serde layer as axum's `Json` and `Query` read them.
import { describe, expect, test } from "bun:test";

import { deserializeJson, queryFromUri, SerdeError } from "../../../../core/index.ts";

import { AskInSchema, GrantInSchema, RequestListSchema } from "./index.ts";

const ID = "01930000-0000-7000-8000-0000000000b0";

/** The value, or `err <kind>` when serde refuses it (`data`: 422 for a body, 400 for a query). */
function run(f: () => unknown): unknown {
  try {
    return f();
  } catch (e) {
    if (e instanceof SerdeError) return `err ${e.kind}`;
    throw e;
  }
}

const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const ask = (v: unknown) => run(() => deserializeJson(bytes(v), AskInSchema));
const grant = (v: unknown) => run(() => deserializeJson(bytes(v), GrantInSchema));
const list = (query: string) => run(() => queryFromUri(`/r?${query}`, RequestListSchema));

describe("m3::access_requests request schemas", () => {
  test("an ask needs a level; its message defaults to empty and is never null", () => {
    expect(ask({ level: "edit" })).toEqual({ level: "edit", message: "" });
    expect(ask({ level: "view", message: "please" })).toEqual({ level: "view", message: "please" });
    expect((ask({ level: "admin" }) as { level: string }).level).toBe("admin");
    expect(ask({ level: "edit", message: null })).toBe("err data");
    expect(ask({ message: "x" })).toBe("err data");
    expect(ask({ level: "owner" })).toBe("err data");
    expect(ask({ level: "edit", why: "x" })).toBe("err data");
  });

  test("a grant's level is optional", () => {
    expect(grant({})).toEqual({ level: null });
    expect(grant({ level: null })).toEqual({ level: null });
    expect(grant({ level: "comment" })).toEqual({ level: "comment" });
    expect(grant({ level: "comment", note: "x" })).toBe("err data");
  });

  test("the list query's fields are all optional", () => {
    expect(list("")).toEqual({ limit: null, cursor: null, status: null, page_id: null });
    expect(list(`limit=3&cursor=c&status=all&page_id=${ID.toUpperCase()}&x=y`)).toEqual({
      limit: 3,
      cursor: "c",
      status: "all",
      page_id: ID,
    });
    for (const bad of ["page_id=", "limit=-2", "limit=abc", "status=all&status=pending"]) {
      expect([bad, list(bad)]).toEqual([bad, "err data"]);
    }
  });
});
