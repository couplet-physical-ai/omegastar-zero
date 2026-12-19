import { describe, expect, test } from "bun:test";

import { OmzError } from "./error.ts";
import { MAX_UUID, newId, requireV7, uuidVersion } from "./ids.ts";

describe("ids", () => {
  test("client ids must be v7", () => {
    const v7 = newId();
    expect(requireV7(v7)).toBe(v7);
    let thrown: unknown;
    try {
      requireV7(MAX_UUID);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OmzError);
    expect((thrown as OmzError).kind).toBe("bad_request");
    expect((thrown as OmzError).code).toBe("invalid_id");
    expect(uuidVersion(requireV7(undefined))).toBe(7);
  });

  test("id types are bare uuids on the wire", () => {
    const id = newId();
    expect(uuidVersion(id)).toBe(7);
    const json = JSON.stringify(id);
    expect(json).toBe(`"${id}"`);
    expect(JSON.parse(json)).toBe(id);
  });
});
