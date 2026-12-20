import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import { Actor, newId } from "../../core/index.ts";
import type { ActorData, OmzError } from "../../core/index.ts";
import { caller, merged, relevant, stale } from "./keys.ts";
import type { Caller } from "./keys.ts";
import { ErpError } from "./model.ts";

const NIL = "00000000-0000-0000-0000-000000000000";

function actor(data: ActorData): Actor {
  return new Actor(data);
}

/** What `caller` threw, as kind and code. */
function refusal(work: () => unknown): OmzError {
  try {
    work();
  } catch (error) {
    if (error instanceof ErpError && error.error !== null) {
      return error.error;
    }
    throw error;
  }
  throw new Error("no error");
}

function who(permissions: string[]): Caller {
  return { person: NIL, email: null, permissions, complete: true };
}

function scoped(permissions: string[]): Caller {
  return { ...who(permissions), complete: false };
}

describe("keys", () => {
  test("only erp permissions and admin matter", () => {
    const roles = ["member", "erp:write", "chat:read", "erp:read", "erp:write", "admin"];
    expect(relevant(roles)).toEqual(["admin", "erp:read", "erp:write"]);
    expect(relevant(["member"])).toEqual([]);
  });

  test("callers are people", () => {
    const id = newId();
    const user = caller(actor({ kind: "user", id, email: "ada@example.com", roles: ["erp:read"] }));
    expect(user.person).toBe(id);
    expect(user.email).toBe("ada@example.com");
    expect(user.complete).toBe(true);
    const key = caller(actor({ kind: "api_key", key_id: newId(), owner: id, scopes: ["erp:approve", "people:read"] }));
    expect(key.person).toBe(id);
    expect(key.email).toBeNull();
    expect(key.permissions).toEqual(["erp:approve"]);
    expect(key.complete).toBe(false);
    expect(refusal(() => caller(actor({ kind: "anonymous" }))).kind).toBe("unauthorized");
    for (const data of [{ kind: "local_root" }, { kind: "setup" }] as const) {
      const refused = refusal(() => caller(actor(data)));
      expect(refused.kind).toBe("domain");
      expect(refused.code).toBe("erp_needs_person");
    }
  });

  test("keys are issued again when permissions change", () => {
    const stored = ["erp:read", "erp:write"];
    expect(stale(who(["erp:read"]), null)).toBe(true);
    expect(stale(who(["erp:read", "erp:write"]), stored)).toBe(false);
    expect(stale(who(["erp:read"]), stored)).toBe(true);
    expect(stale(scoped(["erp:read"]), stored)).toBe(false);
    expect(stale(scoped(["erp:approve"]), stored)).toBe(true);
    expect(stale(scoped(["erp:read"]), null)).toBe(true);
  });

  test("api keys add to what is stored", () => {
    const stored = ["erp:read", "erp:write"];
    expect(merged(who(["erp:read"]), stored)).toEqual(["erp:read"]);
    expect(merged(scoped(["erp:approve"]), stored)).toEqual(["erp:approve", "erp:read", "erp:write"]);
    expect(merged(scoped(["erp:read", "erp:read"]), null)).toEqual(["erp:read"]);
  });
});
