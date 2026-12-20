import { describe, expect, it } from "vitest";

import { taskWord } from "./format";

describe("task words", () => {
  it("names the pause, resume, reset and delete tasks in words", () => {
    expect(taskWord("qmpause")).toBe("Pause VM");
    expect(taskWord("qmresume")).toBe("Resume VM");
    expect(taskWord("qmreset")).toBe("Reset VM");
    expect(taskWord("vzdestroy")).toBe("Delete CT");
  });

  it("keeps a type it does not know as it is", () => {
    expect(taskWord("cephcreateosd")).toBe("cephcreateosd");
  });
});
