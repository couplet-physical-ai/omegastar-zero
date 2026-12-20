import { describe, expect, test } from "bun:test";

import { deserializeJson, queryFromUri, SerdeError } from "../../core/index.ts";

import { RestoreInSchema, TrashFilterSchema } from "./trash.ts";

/** The value, or `err <kind>` when serde refuses it (`data`: 422 for a body, 400 for a query). */
function outcome(run: () => unknown): unknown {
  try {
    return run();
  } catch (e) {
    if (e instanceof SerdeError) return `err ${e.kind}`;
    throw e;
  }
}

const body = (text: string) => outcome(() => deserializeJson(new TextEncoder().encode(text), RestoreInSchema));
const filter = (uri: string) => outcome(() => queryFromUri(uri, TrashFilterSchema));

// TS-only: trash.rs has no tests; these pin the request structs as serde reads them.
describe("trash", () => {
  test("a restore body and the trash filter read like RestoreIn and TrashFilter", () => {
    expect(body("{}")).toEqual({ inherit: null });
    expect(body('{"inherit":null}')).toEqual({ inherit: null });
    expect(body('{"inherit":true}')).toEqual({ inherit: true });
    expect(body('{"inherit":"yes"}')).toBe("err data");
    expect(body('{"nope":1}')).toBe("err data");
    expect(filter("/t")).toEqual({ space: null });
    expect(filter("/t?space=eng&other=x")).toEqual({ space: "eng" });
    expect(filter("/t?space=a&space=b")).toBe("err data");
  });
});
