import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import { engines } from "../services/index.ts";
import { register } from "./index.ts";

describe("backup", () => {
  test("the erp backs up its own data under its module id", () => {
    register();
    const found = engines.find("erp");
    if (found === null) throw new Error("the erp is not registered");
    expect(found.id()).toBe("erp");
    expect(engines.engineOwnBackup(found)).not.toBeNull();
  });
});
