import { describe, expect, test } from "bun:test";

import type { Hono } from "hono";

import { Actor, type AppState, type Authenticator, type OmzEnv, newId } from "../../core/index.ts";
import { TempDb, moduleApp, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";
import type { AuditEntry } from "./routes.ts";

interface ErrorBody {
  error: { code: string; message: string; fields?: Record<string, string> };
}
interface AuditPage {
  items: AuditEntry[];
  next_cursor: string | null;
}

const ADA = newId();
const BEA = newId();
const ROOT = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
const MEMBER = Actor.user({ id: BEA, email: "bea@example.com", roles: ["people:read"] });

function actors(named: Record<string, Actor>): Authenticator {
  return (_state, headers) => Promise.resolve(named[headers.get("x-test-actor") ?? ""] ?? Actor.anonymous());
}

/** The module's routes on a database of their own with four audit entries, which is dropped afterwards. */
async function withApp(run: (app: Hono<OmzEnv>, state: AppState) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const db = await temp.connect();
  try {
    const state = testState([spec()], { authenticator: actors({ root: ROOT, member: MEMBER }) });
    await state.attachDb(db);
    const rows: [string, string | null, string, string, string][] = [
      ["2026-01-01T10:00:00Z", ADA, "people.create", "person:1", "user"],
      ["2026-01-02T10:00:00Z", BEA, "people.update", "person:1", "user"],
      ["2026-01-03T10:00:00Z", ADA, "tasks.create", "task:1", "user"],
      ["2026-01-04T10:00:00Z", null, "drive.sync", "drive", "system"],
    ];
    for (const [at, actor, action, target, kind] of rows) {
      await state.db().sql.unsafe(
        "INSERT INTO omz.audit_log (id, at, actor_kind, actor_id, action, target, data) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [newId(), at, kind, actor, action, target, state.db().sql.json({ n: action })],
      );
    }
    await run(moduleApp(state), state);
  } finally {
    await db.close();
    await temp.drop();
  }
}

async function get<T>(app: Hono<OmzEnv>, who: string, path: string): Promise<[number, T]> {
  const response = await app.request(path, { headers: { "x-test-actor": who } });
  return [response.status, (await response.json()) as T];
}

function actions(page: AuditPage): string[] {
  return page.items.map((item) => item.action);
}

describe("audit.list", () => {
  test("an admin lists entries newest first with every field", async () => {
    await withApp(async (app) => {
      const [status, page] = await get<AuditPage>(app, "root", "/api/v1/audit");
      expect(status).toBe(200);
      expect(actions(page)).toEqual(["drive.sync", "tasks.create", "people.update", "people.create"]);
      expect(page.next_cursor).toBeNull();
      const last = page.items[3];
      expect(Object.keys(last ?? {}).toSorted()).toEqual(["action", "actor_id", "actor_kind", "at", "data", "id", "target"]);
      expect(last?.at).toBe("2026-01-01T10:00:00.000000Z");
      expect(last?.actor_id).toBe(ADA);
      expect(last?.actor_kind).toBe("user");
      expect(last?.target).toBe("person:1");
      expect(last?.data).toEqual({ n: "people.create" });
      expect(page.items[0]?.actor_id).toBeNull();
    });
  });

  test("a caller without audit:read gets 403 in the error shape", async () => {
    await withApp(async (app) => {
      const [status, body] = await get<ErrorBody>(app, "member", "/api/v1/audit");
      expect(status).toBe(403);
      expect(body.error.code).toBe("forbidden");
      const [anonymous] = await get<ErrorBody>(app, "nobody", "/api/v1/audit");
      expect(anonymous).toBe(401);
    });
  });

  test("filters by module, actor, action and time", async () => {
    await withApp(async (app) => {
      const cases: [string, string[]][] = [
        ["module=people", ["people.update", "people.create"]],
        ["module=peop", []],
        [`actor=${ADA}`, ["tasks.create", "people.create"]],
        ["action=people.update", ["people.update"]],
        ["from=2026-01-02T10:00:00Z", ["drive.sync", "tasks.create", "people.update"]],
        ["to=2026-01-02T10:00:00%2B00:00", ["people.update", "people.create"]],
        ["from=2026-01-02T00:00:00Z&to=2026-01-03T23:00:00Z&module=tasks", ["tasks.create"]],
      ];
      for (const [query, expected] of cases) {
        const [status, page] = await get<AuditPage>(app, "root", `/api/v1/audit?${query}`);
        expect(status).toBe(200);
        expect(actions(page)).toEqual(expected);
      }
    });
  });

  test("pages with the cursor across two pages", async () => {
    await withApp(async (app) => {
      const [, first] = await get<AuditPage>(app, "root", "/api/v1/audit?limit=3");
      expect(actions(first)).toEqual(["drive.sync", "tasks.create", "people.update"]);
      expect(first.next_cursor).not.toBeNull();
      const [status, second] = await get<AuditPage>(app, "root", `/api/v1/audit?limit=3&cursor=${first.next_cursor ?? ""}`);
      expect(status).toBe(200);
      expect(actions(second)).toEqual(["people.create"]);
      expect(second.next_cursor).toBeNull();
    });
  });

  test("refuses a bad time, actor or cursor with 400 on the field", async () => {
    await withApp(async (app) => {
      const [status, body] = await get<ErrorBody>(app, "root", "/api/v1/audit?from=yesterday");
      expect(status).toBe(400);
      expect(body.error.code).toBe("invalid_time");
      expect(Object.keys(body.error.fields ?? {})).toEqual(["from"]);
      const [toStatus, toBody] = await get<ErrorBody>(app, "root", "/api/v1/audit?to=2026-01-01");
      expect(toStatus).toBe(400);
      expect(Object.keys(toBody.error.fields ?? {})).toEqual(["to"]);
      const [actorStatus, actorBody] = await get<ErrorBody>(app, "root", "/api/v1/audit?actor=nope");
      expect(actorStatus).toBe(400);
      expect(actorBody.error.code).toBe("invalid_actor");
      const [cursorStatus, cursorBody] = await get<ErrorBody>(app, "root", "/api/v1/audit?cursor=nope");
      expect(cursorStatus).toBe(400);
      expect(cursorBody.error.code).toBe("invalid_cursor");
    });
  });
});
