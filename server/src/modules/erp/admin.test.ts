import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import type { AppState } from "../../core/index.ts";
import { addressChanges, checkedMap, process, routes, statusOf, toDisable } from "./admin.ts";
import type { Addresses, RoleMap } from "./admin.ts";
import { ErpError } from "./model.ts";
import { engineDefault } from "./store.ts";

// The thrown value of `run`.
function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("nothing was thrown");
}

// The fields of an `ErpError` of kind `Invalid`.
function invalidFields(error: unknown): Record<string, string> {
  expect(error).toBeInstanceOf(ErpError);
  const erp = error as ErpError;
  expect(erp.kind).toBe("Invalid");
  return erp.fields;
}

function map(key: string, roles: string[]): RoleMap {
  return { roles: { [key]: roles } };
}

describe("admin", () => {
  test("the admin operations have routes", () => {
    expect(routes({} as AppState).routes.length).toBeGreaterThan(0);
  });

  test("addresses are saved cleared or refused", () => {
    const body: Addresses = { url: " https://erp.example.test/ ", hook_url: "" };
    expect(addressChanges(body)).toEqual([
      ["erp.url", "https://erp.example.test"],
      ["erp.hook_url", null],
    ]);
    expect(addressChanges({ url: null, hook_url: null })).toEqual([]);
    const hook: Addresses = { url: null, hook_url: "http://10.42.0.1:7444" };
    expect(addressChanges(hook)).toEqual([["erp.hook_url", "http://10.42.0.1:7444"]]);
    for (const wrong of ["ftp://erp.example.test", "erp.example.test"]) {
      const fields = invalidFields(thrown(() => addressChanges({ url: wrong, hook_url: wrong })));
      expect(Object.keys(fields)).toEqual(["hook_url", "url"]);
    }
  });

  test("status reports the phase and the processes", () => {
    const engine = { ...engineDefault(), phase: "installing" as const, step: "creating the books" };
    const found = statusOf(engine, "Starting", 3);
    expect(found.health).toBe("starting");
    expect(found.step).toBe("creating the books");
    expect(found.people).toBe(3);
    for (const [health, word] of [
      ["Missing", "missing"],
      ["Stopped", "stopped"],
      ["Ready", "ready"],
    ] as const) {
      expect(statusOf(engine, health, 0).health).toBe(word);
    }
  });

  test("logs come from a known process", () => {
    expect(process(null)).toBe("backend");
    expect(process(" queue ")).toBe("queue");
    const fields = invalidFields(thrown(() => process("shell")));
    expect(Object.keys(fields)).toEqual(["process"]);
    expect(fields.process).toContain("backend");
  });

  test("role maps name erp permissions and ordinary roles", () => {
    expect(() => checkedMap(map("erp:write", ["Purchase User"]))).not.toThrow();
    expect(() => checkedMap(map("admin", ["System Manager"]))).not.toThrow();
    expect(() => checkedMap(map("chat:read", ["Purchase User"]))).toThrow();
    expect(() => checkedMap(map("erp:admin", ["Administrator"]))).toThrow();
    expect(() => checkedMap(map("erp:read", [" "]))).toThrow();
  });

  test("sync turns off users nobody active has", () => {
    const users = [
      { user: "ada@example.com", enabled: true },
      { user: "gone@example.com", enabled: true },
      { user: "off@example.com", enabled: false },
      { user: "omz-service@erp.local", enabled: true },
    ];
    expect(toDisable(users, ["ADA@example.com"])).toEqual(["gone@example.com"]);
  });
});
