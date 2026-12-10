import { describe, expect, it } from "vitest";

import { linkedSection } from "./index";

describe("linkedSection", () => {
  it("reads a known section from the link", () => {
    expect(linkedSection("?section=approvals&request=r9")).toBe("approvals");
    expect(linkedSection("?section=calls")).toBe("calls");
  });

  it("ignores a missing or unknown section", () => {
    expect(linkedSection("")).toBeNull();
    expect(linkedSection("?section=admin")).toBeNull();
    expect(linkedSection("?request=r9")).toBeNull();
  });
});
