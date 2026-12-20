import { describe, expect, it } from "vitest";

import { drivePublicToken } from "./App";
import { mentionPath } from "./ui/people";

describe("Drive's app routes outside the Drive page", () => {
  it("opens /drive/s/<token> without signing in", () => {
    expect(drivePublicToken("/drive/s/YBCrAVTPijqdyIr")).toBe("YBCrAVTPijqdyIr");
    expect(drivePublicToken("/drive/s/YBCrAVTPijqdyIr/")).toBe("YBCrAVTPijqdyIr");
    expect(drivePublicToken("/drive/s/a%20b")).toBe("a b");
    expect(drivePublicToken("/drive/s/")).toBeNull();
    expect(drivePublicToken("/drive/s/a/b")).toBeNull();
    expect(drivePublicToken("/drive")).toBeNull();
    expect(drivePublicToken("/drive/s/%E0%A4%A")).toBeNull();
  });

  it("links a file mention to its Drive page", () => {
    const file = { kind: "file", id: "0a1b--s2c3d--n4e5f", label: "Budget.xlsx", start: 0, end: 0 } as Parameters<typeof mentionPath>[0];
    expect(mentionPath(file)).toBe("/drive/items/0a1b%242c3d!4e5f");
  });
});
