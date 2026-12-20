import { describe, expect, test } from "bun:test";

import { OmzError } from "../../core/index.ts";

import { allow, refused } from "./widen.ts";

const ok = (run: () => void): boolean => {
  try {
    run();
    return true;
  } catch {
    return false;
  }
};

const no = (): OmzError => refused("docs_copy_widens", "copy", "h");

describe("widen", () => {
  test("widen needs admin and a widening write is refused without it", () => {
    expect(ok(() => allow(null, false, false, no()))).toBe(true);
    expect(ok(() => allow(null, true, false, no()))).toBe(false);
    expect(ok(() => allow(null, true, true, no()))).toBe(true);
    expect(ok(() => allow(OmzError.unauthorized(), false, true, no()))).toBe(false);
    expect(ok(() => allow(OmzError.unauthorized(), false, false, no()))).toBe(true);
    const error = no();
    expect(error.kind === "domain" && error.body().error.code === "docs_copy_widens" && error.status() === 409).toBe(
      true,
    );
  });
});
