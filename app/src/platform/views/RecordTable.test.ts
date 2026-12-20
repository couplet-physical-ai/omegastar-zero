import { describe, expect, it } from "vitest";

import type { ApiSpec } from "../types";
import { sortFrom, sortOptions } from "./RecordTable";

const spec = { title: "Equipment", fields: { name: { type: "string" }, serial_no: { type: "string" } } } as unknown as ApiSpec;

describe("the phone's sort menu", () => {
  it("offers the server's order, then each column up and down", () => {
    const options = sortOptions(spec, ["name", "serial_no"]);
    expect(options.map((o) => o.value)).toEqual(["", "name:asc", "name:desc", "serial_no:asc", "serial_no:desc"]);
    expect(options[0]?.label).toBe("Default order");
    expect(options[1]?.label).toMatch(/, ascending$/);
  });

  it("reads a choice back as a sort, keeping field names with colons whole", () => {
    expect(sortFrom("name:desc")).toEqual({ field: "name", dir: "desc" });
    expect(sortFrom("a:b:asc")).toEqual({ field: "a:b", dir: "asc" });
    expect(sortFrom("")).toBeNull();
    expect(sortFrom("name:sideways")).toBeNull();
  });
});
