import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { Actor } from "./actor.ts";
import { OmzError } from "./error.ts";
import { actorOf, type OmzEnv } from "./hono.ts";
import { MAX_UUID, NIL_UUID } from "./ids.ts";

const user = (roles: string[]) => Actor.user({ id: NIL_UUID, email: "a@example.com", roles });
const key = (scopes: string[]) => Actor.apiKey({ key_id: NIL_UUID, owner: MAX_UUID, scopes });

function thrown(run: () => void): OmzError | undefined {
  try {
    run();
  } catch (error) {
    return error as OmzError;
  }
  return undefined;
}

async function whoami(actor?: Actor): Promise<string> {
  const app = new Hono<OmzEnv>();
  app.use("*", async (c, next) => {
    if (actor) c.set("actor", actor);
    await next();
  });
  app.get("/", (c) => c.text(actorOf(c).kind()));
  return (await app.request("/")).text();
}

describe("actor", () => {
  test("permissions come from roles, scopes or admin", () => {
    const cases: [Actor, string, boolean][] = [
      [user(["people:read"]), "people:read", true],
      [user(["people:read"]), "people:write", false],
      [user(["admin"]), "chat:admin", true],
      [key(["chat:read"]), "chat:read", true],
      [key(["chat:read"]), "chat:write", false],
      [key(["admin"]), "docs:write", true],
      [Actor.anonymous(), "people:read", false],
      [Actor.setup(), "people:read", false],
      [Actor.localRoot(), "people:read", true],
      [Actor.localRoot(), "admin", true],
    ];
    for (const [actor, permission, expected] of cases) expect(actor.can(permission)).toBe(expected);
  });

  test("require tells anonymous from forbidden", () => {
    expect(thrown(() => user(["people:read"]).require("people:read"))).toBeUndefined();
    expect(thrown(() => Actor.anonymous().require("people:read"))?.kind).toBe("unauthorized");
    const forbidden = thrown(() => key([]).require("people:read"));
    expect(forbidden?.kind).toBe("forbidden");
    expect(forbidden?.permission).toBe("people:read");
    expect(thrown(() => Actor.setup().require("people:read"))?.kind).toBe("forbidden");
  });

  test("person is the user or the key owner", () => {
    expect(user([]).person()).toBe(NIL_UUID);
    expect(key([]).person()).toBe(MAX_UUID);
    expect(Actor.setup().person()).toBeUndefined();
    expect(Actor.anonymous().person()).toBeUndefined();
    expect(Actor.localRoot().person()).toBeUndefined();
  });

  test("kinds are distinct snake case names", () => {
    const kinds = [Actor.anonymous(), user([]), key([]), Actor.setup(), Actor.localRoot()].map((a) => a.kind());
    expect(kinds).toEqual(["anonymous", "user", "api_key", "setup", "local_root"]);
  });

  test("serializes as serde's tagged enum", () => {
    expect(JSON.stringify(key(["a"]))).toBe(
      `{"kind":"api_key","key_id":"${NIL_UUID}","owner":"${MAX_UUID}","scopes":["a"]}`,
    );
    expect(JSON.stringify(Actor.setup())).toBe('{"kind":"setup"}');
  });

  test("the extractor reads the actor from the context", async () => {
    expect(await whoami(key([]))).toBe("api_key");
    expect(await whoami()).toBe("anonymous");
  });
});
