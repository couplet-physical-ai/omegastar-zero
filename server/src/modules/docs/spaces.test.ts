import { describe, expect, test } from "bun:test";

import { Hono } from "hono";

import { decodeCursor, json, jsonBody, OmzError, type OmzEnv, onError, queryParams } from "../../core/index.ts";
import {
  changed,
  checkText,
  Confirm,
  patched,
  type Settings,
  SpaceFilter,
  type SpacePatch,
  uuidKey,
  v7,
  zNewSpace,
  zSpacePatch,
} from "./spaces.ts";

/** A bare router answering what core's extractors make of a request (rejections in plain text). */
function probe(): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.get("/filter", (c) => json(c, queryParams(c, SpaceFilter)));
  app.get("/confirm", (c) => json(c, queryParams(c, Confirm)));
  app.post("/new", async (c) => json(c, await jsonBody(c, zNewSpace)));
  app.post("/patch", async (c) => json(c, await jsonBody(c, zSpacePatch)));
  return app;
}

async function get(path: string): Promise<[number, unknown]> {
  const res = await probe().request(path);
  const text = await res.text();
  return [res.status, res.status === 200 ? JSON.parse(text) : text];
}

async function post(path: string, body: string): Promise<[number, unknown]> {
  const res = await probe().request(path, { method: "POST", headers: { "content-type": "application/json" }, body });
  const text = await res.text();
  return [res.status, res.status === 200 ? JSON.parse(text) : text];
}

function failedFields(run: () => void): string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof OmzError && error.kind === "invalid") {
      return Object.keys(error.fields ?? {});
    }
    throw new Error(`expected an invalid field, got ${String(error)}`, { cause: error });
  }
  throw new Error("expected an invalid field, got Ok");
}

function old(): Settings {
  return { name: "Eng", description: "d", icon: "x", home_page_id: null, archived: false };
}

function noPatch(): SpacePatch {
  return { name: null, description: null, icon: null, home_page_id: null, archived: null };
}

const NIL = "00000000-0000-0000-0000-000000000000";

const cursor = (text: string) => Buffer.from(text).toString("base64url");

/** The error code `decodeCursor` refuses a uuid cursor key with. */
function cursorCode(text: string): string {
  try {
    decodeCursor(text, uuidKey);
  } catch (error) {
    if (error instanceof OmzError) return error.body().error.code;
    throw error;
  }
  return "accepted";
}

describe("spaces", () => {
  test("a patch changes only what it names", () => {
    const same = patched(old(), noPatch());
    expect(changed(old(), same).length).toBe(0);
    const p: SpacePatch = { name: "  ", icon: "", archived: true, home_page_id: NIL, description: "e" };
    const next = patched(old(), p);
    expect(next.name).toBe("Eng");
    expect(next.icon).toBeNull();
    expect(changed(old(), next)).toEqual(["description", "icon", "home_page_id", "archived"]);
    const renamed = patched(old(), { ...noPatch(), name: " Ops " });
    expect(changed(old(), renamed)).toEqual(["name"]);
    expect(renamed.name).toBe("Ops");
  });

  test("lengths and ids are checked before sql", () => {
    expect(() => checkText("a".repeat(200), "d".repeat(4000), "i".repeat(64))).not.toThrow();
    expect(failedFields(() => checkText("a".repeat(201), null, null))).toEqual(["name"]);
    expect(failedFields(() => checkText(null, "d".repeat(4001), null))).toEqual(["description"]);
    expect(failedFields(() => checkText(null, null, "i".repeat(65)))).toEqual(["icon"]);
    expect(failedFields(() => checkText("a".repeat(201), null, "i".repeat(65)))).toEqual(["icon", "name"]);
    expect(v7(null).charAt(14)).toBe("7");
    const id = Bun.randomUUIDv7();
    expect(v7(id)).toBe(id);
    expect(() => v7(crypto.randomUUID())).toThrow();
  });
});

describe("spaces request shapes", () => {
  test("the space filter reads Option<String> and Option<bool> fields as serde_urlencoded", async () => {
    expect(await get("/filter")).toEqual([200, { q: null, kind: null, starred: null, include_archived: null }]);
    expect(await get("/filter?q=a+b&kind=team&starred=true&include_archived=false&other=1")).toEqual([
      200,
      { q: "a b", kind: "team", starred: true, include_archived: false },
    ]);
    expect(await get("/filter?q=")).toEqual([200, { q: "", kind: null, starred: null, include_archived: null }]);
    expect(await get("/filter?starred=yes")).toEqual([400, expect.any(String)]);
    expect(await get("/filter?include_archived=")).toEqual([400, expect.any(String)]);
    expect(await get("/confirm")).toEqual([200, { confirm: null }]);
    expect(await get("/confirm?confirm=ENG")).toEqual([200, { confirm: "ENG" }]);
    expect(await get("/filter?q=a&starred=true&q=b")).toEqual([400, expect.any(String)]);
    expect(await get("/confirm?confirm=a&confirm=b")).toEqual([400, expect.any(String)]);
  });

  test("a new space: Option fields take missing or null, defaulted texts take missing only, unknown keys refused", async () => {
    const empty = { id: null, key: null, name: "", description: "", icon: null, kind: null, grants: null };
    expect(await post("/new", "{}")).toEqual([200, empty]);
    expect(
      await post("/new", JSON.stringify({ id: null, key: null, icon: null, kind: null, grants: null })),
    ).toEqual([200, empty]);
    const id = "0190A0E0-0000-7000-8000-000000000001";
    expect(
      await post(
        "/new",
        JSON.stringify({ id, key: "ENG", name: "Eng", description: "d", icon: "x", kind: "team", grants: [] }),
      ),
    ).toEqual([
      200,
      { id: id.toLowerCase(), key: "ENG", name: "Eng", description: "d", icon: "x", kind: "team", grants: [] },
    ]);
    expect(await post("/new", JSON.stringify({ name: null }))).toEqual([422, expect.any(String)]);
    expect(await post("/new", JSON.stringify({ description: null }))).toEqual([422, expect.any(String)]);
    expect(await post("/new", JSON.stringify({ title: "x" }))).toEqual([422, expect.any(String)]);
  });

  test("a space patch: every field takes missing or null, unknown keys refused", async () => {
    const none = { name: null, description: null, icon: null, home_page_id: null, archived: null };
    expect(await post("/patch", "{}")).toEqual([200, none]);
    expect(await post("/patch", JSON.stringify(none))).toEqual([200, none]);
    const nil = "00000000-0000-0000-0000-000000000000";
    expect(
      await post(
        "/patch",
        JSON.stringify({ name: "n", description: "", icon: "", home_page_id: nil, archived: true }),
      ),
    ).toEqual([200, { name: "n", description: "", icon: "", home_page_id: nil, archived: true }]);
    expect(await post("/patch", JSON.stringify({ archive: true }))).toEqual([422, expect.any(String)]);
  });

  test("a uuid cursor key is a serde Uuid", () => {
    expect(decodeCursor(cursor('"{0190A0E0-0000-7000-8000-000000000001}"'), uuidKey)).toBe(
      "0190a0e0-0000-7000-8000-000000000001",
    );
    expect(cursorCode(cursor("5"))).toBe("invalid_cursor");
    expect(cursorCode(cursor('"nope"'))).toBe("invalid_cursor");
  });
});
