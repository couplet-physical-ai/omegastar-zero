import { describe, expect, test } from "bun:test";

import { RuntimeError } from "./error.ts";

describe("error", () => {
  test("the chain names every cause", () => {
    const error = new RuntimeError({ kind: "Spawn", command: "k3s kubectl", source: new Error("no such file") });
    expect(error.chain()).toBe("cannot run `k3s kubectl`: no such file");
  });
});
