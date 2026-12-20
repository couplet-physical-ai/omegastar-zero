// Several assignees per task: the rules, then the whole path on a database of its own and a stand-in engine
// (`fake-engine.ts`, Kaneo 2.53's shapes). The path covers API writes and reads, filters, notifications once
// per person, removal, and updating a v0.2.5 database.

import { readFileSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { Actor, type AppState, Migrator, module, OmzError, runMigrations, Secret, settings } from "../../core/index.ts";
import { MIGRATOR as CORE } from "../../core/migrations/index.ts";
import { moduleApp, TempDb, testState } from "../../core/testing.ts";
import { spec as mentionsSpec } from "../mentions/index.ts";
import { spec as notifySpec } from "../notify/index.ts";
import { spec as peopleSpec } from "../people/index.ts";
import { spec as servicesSpec } from "../services/index.ts";
import { added, assigneesOf, MAX_ASSIGNEES, wanted } from "./assignees.ts";
import { FakeKaneo } from "./fake-engine.ts";
import { URL_SETTING as HOOK_URL_SETTING } from "./hooks.ts";
import { adopt, spec as tasksSpec } from "./index.ts";

const ADA = "0193f1a2-0000-7000-8000-00000000000a";
const BOB = "0193f1a2-0000-7000-8000-00000000000b";
const CY = "0193f1a2-0000-7000-8000-00000000000c";
const DEE = "0193f1a2-0000-7000-8000-00000000000d";

/** What `wanted` refuses `input` with: status, code and fields; `null` when it takes it. */
function refused(input: Parameters<typeof wanted>[0]): unknown {
  try {
    wanted(input);
  } catch (error) {
    return error instanceof OmzError ? [error.status(), error.code, Object.keys(error.fields ?? {})] : error;
  }
  return null;
}

describe("the rules", () => {
  test("the engine's assignee comes first, then the others the server keeps", () => {
    // Before v0.3.0 the server kept no list: the engine's one assignee is the list.
    expect(assigneesOf(BOB, [])).toEqual([BOB]);
    expect(assigneesOf(null, [])).toEqual([]);
    expect(assigneesOf(BOB, [BOB, CY, DEE])).toEqual([BOB, CY, DEE]);
    // The engine was unassigned outside the server: nobody.
    expect(assigneesOf(null, [BOB, CY])).toEqual([]);
    // The engine was given someone else outside the server: they replace the old first.
    expect(assigneesOf(DEE, [BOB, CY])).toEqual([DEE, CY]);
    expect(assigneesOf(CY, [BOB, CY])).toEqual([CY]);
  });

  test("what a write asks for", () => {
    expect(wanted({})).toBeUndefined();
    expect(wanted({ assignee_ids: null })).toBeUndefined();
    // `assignee_id` alone works as it did: exactly that person, or nobody.
    expect(wanted({ assignee_id: BOB })).toEqual([BOB]);
    expect(wanted({ assignee_id: null })).toEqual([]);
    expect(wanted({ assignee_ids: [BOB, CY, BOB] })).toEqual([BOB, CY]);
    expect(wanted({ assignee_ids: [] })).toEqual([]);
    expect(wanted({ assignee_ids: [CY, BOB], assignee_id: CY })).toEqual([CY, BOB]);
    expect(wanted({ assignee_ids: [], assignee_id: null })).toEqual([]);
    expect(refused({ assignee_ids: [CY, BOB], assignee_id: BOB })).toEqual([400, "tasks_assignees_mismatch", ["assignee_id"]]);
    expect(refused({ assignee_ids: [], assignee_id: BOB })).toEqual([400, "tasks_assignees_mismatch", ["assignee_id"]]);
    const many = Array.from({ length: MAX_ASSIGNEES + 1 }, (_, n) => `0193f1a2-0000-7000-8000-${String(n).padStart(12, "0")}`);
    expect(refused({ assignee_ids: many })).toEqual([400, "tasks_too_many_assignees", ["assignee_ids"]]);
    expect(wanted({ assignee_ids: many.slice(1) })).toHaveLength(MAX_ASSIGNEES);
  });

  test("the newly assigned", () => {
    expect(added([BOB], [BOB, CY])).toEqual([CY]);
    expect(added([BOB, CY], [CY])).toEqual([]);
    expect(added([], [DEE, BOB])).toEqual([DEE, BOB]);
  });
});

type Json = Record<string, unknown> & { items?: Json[] };

/** A server with Tasks on a new database, adopted onto a fake engine, and the four people. */
class World {
  private constructor(
    readonly temp: TempDb,
    readonly state: AppState,
    readonly engine: FakeKaneo,
    readonly server: ReturnType<typeof Bun.serve>,
  ) {}

  /** `null` without `OMZ_TEST_DATABASE_URL`. `before` runs on the database before the server attaches it. */
  static async start(before?: (temp: TempDb) => Promise<void>): Promise<World | null> {
    const temp = await TempDb.create();
    if (temp === null) return null;
    await before?.(temp);
    const state = testState([peopleSpec(), notifySpec(), tasksSpec(), servicesSpec(), mentionsSpec()], {
      authenticator: (_state, headers) => {
        const id = headers.get("x-person") ?? "";
        const roles = id === ADA ? ["admin"] : ["tasks:read", "tasks:write"];
        return Promise.resolve(Actor.user({ id, email: `${id}@example.com`, roles }));
      },
    });
    await state.attachDb(await temp.connect());
    const pool = state.db().sql;
    const people: [string, string, string][] = [
      [ADA, "ada@example.com", "Ada Example"],
      [BOB, "bob@example.com", "Bob Example"],
      [CY, "cy@example.com", "Cy Example"],
      [DEE, "dee@example.com", "Dee Example"],
    ];
    for (const [id, email, name] of people) {
      await pool.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [id, email, name]);
    }
    for (const id of ["people", "notify", "tasks", "mentions"]) await module.setState(state, id, "enabled");
    const app = moduleApp(state);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => app.fetch(request) });
    await settings.set(pool, HOOK_URL_SETTING, `http://127.0.0.1:${server.port}/api/v1/tasks/hooks/kaneo`);
    const engine = new FakeKaneo();
    const url = engine.start();
    await adopt(state, {
      url,
      origin: "https://tasks.example.com",
      system_password: new Secret("a-system-password"),
      database_url: null,
    });
    state.setMode("ready");
    return new World(temp, state, engine, server);
  }

  async stop(): Promise<void> {
    await this.engine.stop();
    await this.server.stop(true);
    await this.state.db().close();
    await this.temp.drop();
  }

  /** `method path` as `person`; answers the status and the JSON body. */
  async call(person: string, method: string, path: string, body?: unknown): Promise<[number, Json]> {
    const init: RequestInit = { method, headers: { "x-person": person, "content-type": "application/json" } };
    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await fetch(`http://127.0.0.1:${this.server.port}${path}`, init);
    const text = await response.text();
    return [response.status, (text === "" ? {} : JSON.parse(text)) as Json];
  }

  async ok(person: string, method: string, path: string, body?: unknown): Promise<Json> {
    const [status, json] = await this.call(person, method, path, body);
    expect(status, JSON.stringify(json)).toBeLessThan(300);
    return json;
  }

  /** Every assignment notification so far, `[person, task ref]`, oldest first, once the engine's events are in. */
  async assignments(): Promise<string[][]> {
    await this.engine.settled();
    const rows = (await this.state
      .db()
      .sql.unsafe(
        "SELECT person_id::text AS person, data->>'task_ref' AS ref FROM omz.notify_inbox " +
          "WHERE data->>'module' = 'tasks' AND title LIKE '% assigned you %' ORDER BY id",
      )) as unknown as { person: string; ref: string }[];
    return rows.map((row) => [row.person, row.ref]);
  }

  /** Inbox rows about engine event `event` for each person, counted. */
  async inbox(event: string): Promise<Record<string, number>> {
    await this.engine.settled();
    const rows = (await this.state
      .db()
      .sql.unsafe(
        "SELECT person_id::text AS person, count(*)::int AS n FROM omz.notify_inbox WHERE data->>'event' = $1 GROUP BY 1",
        [event],
      )) as unknown as { person: string; n: number }[];
    return Object.fromEntries(rows.map((row) => [row.person, row.n]));
  }

  /** The engine's one assignee of task `id`, as the person id. */
  async engineAssignee(id: string): Promise<string | null> {
    const user = this.engine.task(id)?.userId ?? null;
    if (user === null) return null;
    const rows = (await this.state
      .db()
      .sql.unsafe("SELECT person_id::text AS person FROM omz.tasks_people WHERE user_id = $1", [user])) as unknown as {
      person: string;
    }[];
    return rows[0]?.person ?? user;
  }

  async stored(id: string): Promise<string[]> {
    const rows = (await this.state
      .db()
      .sql.unsafe("SELECT person_id::text AS person FROM omz.tasks_assignees WHERE task_id = $1 ORDER BY position", [
        id,
      ])) as unknown as { person: string }[];
    return rows.map((row) => row.person);
  }
}

const ids = (page: Json) => (page.items ?? []).map((task) => task.ref);

describe("several assignees through the API", () => {
  let world: World | null = null;
  let project = "";

  beforeAll(async () => {
    world = await World.start();
    if (world === null) return;
    // Everyone has an engine account, as after the first sync.
    for (const person of [ADA, BOB, CY, DEE]) await world.ok(person, "GET", "/api/v1/tasks/workspaces");
    const made = await world.ok(ADA, "POST", "/api/v1/tasks/projects", { name: "Launch", key: "LAU" });
    project = String(made.id);
  });

  afterAll(async () => {
    await world?.stop();
  });

  test("a new task with several assignees: each is told once, the engine keeps the first", async () => {
    if (world === null) return;
    const before = await world.assignments();
    const task = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${project}/tasks`, {
      title: "Write the plan",
      assignee_ids: [BOB, CY],
    });
    expect([task.assignee_id, task.assignee_ids]).toEqual([BOB, [BOB, CY]]);
    expect(await world.engineAssignee(String(task.id))).toBe(BOB);
    const read = await world.ok(DEE, "GET", `/api/v1/tasks/items/${String(task.ref)}`);
    expect([read.assignee_id, read.assignee_ids]).toEqual([BOB, [BOB, CY]]);
    // Bob hears through the engine's event, Cy from the server; the actor hears nothing.
    expect((await world.assignments()).slice(before.length).toSorted()).toEqual(
      [
        [BOB, task.ref],
        [CY, task.ref],
      ].toSorted() as string[][],
    );
  });

  test("assignee_id alone works as it always did", async () => {
    if (world === null) return;
    const one = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${project}/tasks`, {
      title: "One person",
      assignee_id: DEE,
    });
    expect([one.assignee_id, one.assignee_ids]).toEqual([DEE, [DEE]]);
    const none = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${project}/tasks`, { title: "Nobody yet" });
    expect([none.assignee_id, none.assignee_ids]).toEqual([null, []]);
    expect(await world.stored(String(none.id))).toEqual([]);
    // On a task with several, `assignee_id` alone makes that person the only one.
    const many = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${project}/tasks`, {
      title: "Several then one",
      assignee_ids: [BOB, CY, DEE],
    });
    const after = await world.ok(ADA, "PATCH", `/api/v1/tasks/items/${String(many.id)}`, { assignee_id: CY });
    expect([after.assignee_id, after.assignee_ids]).toEqual([CY, [CY]]);
    const cleared = await world.ok(ADA, "PATCH", `/api/v1/tasks/items/${String(many.id)}`, { assignee_id: null });
    expect([cleared.assignee_id, cleared.assignee_ids]).toEqual([null, []]);
    expect(await world.engineAssignee(String(many.id))).toBeNull();
    // A write without either field leaves the assignees alone.
    await world.ok(ADA, "PATCH", `/api/v1/tasks/items/${String(one.id)}`, { assignee_ids: [DEE, BOB] });
    const titled = await world.ok(ADA, "PATCH", `/api/v1/tasks/items/${String(one.id)}`, { title: "Renamed" });
    expect(titled.assignee_ids).toEqual([DEE, BOB]);
  });

  test("a change tells only the newly assigned, once", async () => {
    if (world === null) return;
    const task = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${project}/tasks`, {
      title: "Hand over",
      assignee_ids: [BOB],
    });
    const ref = String(task.ref);
    const mark = (await world.assignments()).length;
    // A new first person: the engine's event finds them kept and stays quiet, the server tells them.
    const moved = await world.ok(ADA, "PATCH", `/api/v1/tasks/items/${ref}`, { assignee_ids: [CY, BOB, DEE] });
    expect([moved.assignee_id, moved.assignee_ids]).toEqual([CY, [CY, BOB, DEE]]);
    expect(await world.engineAssignee(String(task.id))).toBe(CY);
    expect((await world.assignments()).slice(mark).toSorted()).toEqual(
      [
        [CY, ref],
        [DEE, ref],
      ].toSorted() as string[][],
    );
    // The same list again, or a new order, tells nobody.
    const mark2 = (await world.assignments()).length;
    await world.ok(ADA, "PATCH", `/api/v1/tasks/items/${ref}`, { assignee_ids: [CY, BOB, DEE] });
    const reordered = await world.ok(ADA, "PATCH", `/api/v1/tasks/items/${ref}`, { assignee_ids: [BOB, CY, DEE], assignee_id: BOB });
    expect(reordered.assignee_ids).toEqual([BOB, CY, DEE]);
    expect((await world.assignments()).slice(mark2)).toEqual([]);
    // Assigning yourself tells nobody.
    await world.ok(ADA, "PATCH", `/api/v1/tasks/items/${ref}`, { assignee_ids: [BOB, CY, DEE, ADA] });
    expect((await world.assignments()).slice(mark2)).toEqual([]);
  });

  test("a mismatched pair is refused and changes nothing", async () => {
    if (world === null) return;
    const task = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${project}/tasks`, {
      title: "Stay put",
      assignee_ids: [BOB, CY],
    });
    const [status, body] = await world.call(ADA, "PATCH", `/api/v1/tasks/items/${String(task.id)}`, {
      assignee_id: CY,
      assignee_ids: [BOB, CY],
    });
    const error = body.error as { code: string; fields: Record<string, string> };
    expect([status, error.code, Object.keys(error.fields)]).toEqual([400, "tasks_assignees_mismatch", ["assignee_id"]]);
    const [made] = await world.call(ADA, "POST", `/api/v1/tasks/projects/${project}/tasks`, {
      title: "Refused",
      assignee_id: BOB,
      assignee_ids: [],
    });
    expect(made).toBe(400);
    expect((await world.ok(ADA, "GET", `/api/v1/tasks/items/${String(task.id)}`)).assignee_ids).toEqual([BOB, CY]);
  });

  test("add and remove one person", async () => {
    if (world === null) return;
    const task = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${project}/tasks`, {
      title: "One at a time",
      assignee_ids: [BOB],
    });
    const at = (person: string) => `/api/v1/tasks/items/${String(task.ref)}/assignees/${person}`;
    const mark = (await world.assignments()).length;
    const two = await world.ok(BOB, "PUT", at(CY));
    expect([two.assignee_id, two.assignee_ids]).toEqual([BOB, [BOB, CY]]);
    // Again: nothing changes, nobody hears twice.
    expect((await world.ok(BOB, "PUT", at(CY))).assignee_ids).toEqual([BOB, CY]);
    expect((await world.assignments()).slice(mark)).toEqual([[CY, String(task.ref)]]);
    // The first goes: the next is the first, in the engine too.
    const one = await world.ok(CY, "DELETE", at(BOB));
    expect([one.assignee_id, one.assignee_ids]).toEqual([CY, [CY]]);
    expect(await world.engineAssignee(String(task.id))).toBe(CY);
    // Removing someone who is not on it changes nothing.
    expect((await world.ok(CY, "DELETE", at(DEE))).assignee_ids).toEqual([CY]);
    const none = await world.ok(CY, "DELETE", at(CY));
    expect([none.assignee_id, none.assignee_ids]).toEqual([null, []]);
    expect(await world.engineAssignee(String(task.id))).toBeNull();
    // Cy became first when Bob left and was not told again; nobody hears about a removal.
    expect((await world.assignments()).slice(mark)).toEqual([[CY, String(task.ref)]]);
    const [status, body] = await world.call(CY, "PUT", "/api/v1/tasks/items/LAU-999/assignees/" + CY);
    expect([status, (body.error as { code: string }).code]).toEqual([404, "not_found"]);
    const [bad] = await world.call(CY, "PUT", at("not-a-uuid"));
    expect(bad).toBe(400);
  });

  test("someone who left cannot join a task, and taking anyone off still works", async () => {
    if (world === null) return;
    const task = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${project}/tasks`, {
      title: "Before Dee left",
      assignee_ids: [BOB, DEE],
    });
    const pool = world.state.db().sql;
    await pool.unsafe("UPDATE omz.people SET active = false WHERE id = $1", [DEE]);
    await pool.unsafe("UPDATE omz.tasks_people SET active = false WHERE person_id = $1", [DEE]);
    try {
      const other = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${project}/tasks`, { title: "After" });
      const [status, body] = await world.call(ADA, "PATCH", `/api/v1/tasks/items/${String(other.id)}`, {
        assignee_ids: [BOB, DEE],
      });
      const error = body.error as { code: string; fields?: Record<string, string> };
      expect([status, error.code, Object.keys(error.fields ?? {})]).toEqual([400, "tasks_person_inactive", ["assignee_ids"]]);
      const [joined, addBody] = await world.call(ADA, "PUT", `/api/v1/tasks/items/${String(other.id)}/assignees/${DEE}`);
      expect([joined, (addBody.error as { code: string }).code]).toEqual([400, "tasks_person_inactive"]);
      // Dee keeps a place they already had, and becomes the first when Bob goes.
      const kept = await world.ok(ADA, "PATCH", `/api/v1/tasks/items/${String(task.id)}`, { assignee_ids: [BOB, DEE, CY] });
      expect(kept.assignee_ids).toEqual([BOB, DEE, CY]);
      const left = await world.ok(ADA, "DELETE", `/api/v1/tasks/items/${String(task.id)}/assignees/${BOB}`);
      expect([left.assignee_id, left.assignee_ids]).toEqual([DEE, [DEE, CY]]);
      const off = await world.ok(ADA, "DELETE", `/api/v1/tasks/items/${String(task.id)}/assignees/${DEE}`);
      expect(off.assignee_ids).toEqual([CY]);
    } finally {
      await pool.unsafe("UPDATE omz.people SET active = true WHERE id = $1", [DEE]);
      await pool.unsafe("UPDATE omz.tasks_people SET active = true WHERE person_id = $1", [DEE]);
    }
  });

  test("every assignee hears about a status change", async () => {
    if (world === null) return;
    const task = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${project}/tasks`, {
      title: "Move along",
      assignee_ids: [BOB, CY],
    });
    const before = await world.inbox("task.status_changed");
    await world.ok(ADA, "PATCH", `/api/v1/tasks/items/${String(task.id)}`, { status: "done" });
    const after = await world.inbox("task.status_changed");
    expect([(after[BOB] ?? 0) - (before[BOB] ?? 0), (after[CY] ?? 0) - (before[CY] ?? 0), after[ADA] ?? 0]).toEqual([
      1, 1, 0,
    ]);
  });

  test("filters and my tasks match any assignee", async () => {
    if (world === null) return;
    const shared = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${project}/tasks`, {
      title: "Shared work",
      assignee_ids: [BOB, DEE],
    });
    const mine = await world.ok(DEE, "GET", "/api/v1/tasks/mine");
    expect(ids(mine)).toContain(shared.ref);
    for (const task of mine.items ?? []) expect(task.assignee_ids).toContain(DEE);
    const byDee = await world.ok(ADA, "GET", `/api/v1/tasks/projects/${project}/tasks?assignee_id=${DEE}&limit=100`);
    expect(ids(byDee)).toContain(shared.ref);
    for (const task of byDee.items ?? []) expect(task.assignee_ids).toContain(DEE);
    const byBob = await world.ok(ADA, "GET", `/api/v1/tasks/projects/${project}/tasks?assignee_id=${BOB}&limit=100`);
    expect(ids(byBob)).toContain(shared.ref);
    // Every listed task carries its whole list.
    const all = await world.ok(ADA, "GET", `/api/v1/tasks/projects/${project}/tasks?limit=100`);
    expect((all.items ?? []).find((task) => task.ref === shared.ref)?.assignee_ids).toEqual([BOB, DEE]);
    // Taken off, the task leaves their lists.
    await world.ok(ADA, "DELETE", `/api/v1/tasks/items/${String(shared.id)}/assignees/${DEE}`);
    expect(ids(await world.ok(DEE, "GET", "/api/v1/tasks/mine"))).not.toContain(shared.ref);
  });

  test("a change made in the engine itself wins", async () => {
    if (world === null) return;
    const task = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${project}/tasks`, {
      title: "Changed elsewhere",
      assignee_ids: [BOB, CY],
    });
    const raw = world.engine.task(String(task.id));
    const dee = [...world.engine.users.values()].find((user) => user.email === "dee@example.com");
    if (raw === undefined || dee === undefined) throw new Error("no engine task or user");
    raw.userId = dee.id;
    expect((await world.ok(ADA, "GET", `/api/v1/tasks/items/${String(task.id)}`)).assignee_ids).toEqual([DEE, CY]);
    raw.userId = null;
    expect((await world.ok(ADA, "GET", `/api/v1/tasks/items/${String(task.id)}`)).assignee_ids).toEqual([]);
  });

  test("deleting a task or a project forgets its lists", async () => {
    if (world === null) return;
    const task = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${project}/tasks`, {
      title: "Short lived",
      assignee_ids: [BOB, CY],
    });
    expect(await world.stored(String(task.id))).toEqual([BOB, CY]);
    await world.ok(ADA, "DELETE", `/api/v1/tasks/items/${String(task.id)}`);
    expect(await world.stored(String(task.id))).toEqual([]);
    const other = await world.ok(ADA, "POST", "/api/v1/tasks/projects", { name: "Scratch", key: "SCR" });
    const kept = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${String(other.id)}/tasks`, {
      title: "Gone with it",
      assignee_ids: [CY, DEE],
    });
    await world.ok(ADA, "DELETE", `/api/v1/tasks/projects/${String(other.id)}`);
    expect(await world.stored(String(kept.id))).toEqual([]);
  });
});

/** The engine call that reads a page of `project`'s tasks, as the fake engine names calls. */
const pages = (project: string): string => `GET /api/task/tasks/${project}`;

/** Every task of `GET /api/v1/tasks/mine` as `person`, page after page. */
async function allMine(world: World, person: string): Promise<Json[]> {
  const out: Json[] = [];
  let cursor: string | null = null;
  do {
    const page: Json = await world.ok(person, "GET", `/api/v1/tasks/mine?limit=100${cursor === null ? "" : `&cursor=${cursor}`}`);
    out.push(...(page.items ?? []));
    cursor = (page.next_cursor as string | null | undefined) ?? null;
  } while (cursor !== null);
  return out;
}

describe("my tasks across projects", () => {
  let world: World | null = null;
  const made: string[] = [];
  let bob: string | null = null;

  beforeAll(async () => {
    world = await World.start();
    if (world === null) return;
    for (const person of [ADA, BOB, CY, DEE]) await world.ok(person, "GET", "/api/v1/tasks/workspaces");
    for (const [name, key] of [
      ["Alpha", "ALP"],
      ["Beta", "BET"],
      ["Gamma", "GAM"],
      ["Delta", "DEL"],
      ["Old", "OLD"],
    ]) {
      made.push(String((await world.ok(ADA, "POST", "/api/v1/tasks/projects", { name, key })).id));
    }
    const engine = world.engine;
    const userOf = (email: string): string | null =>
      [...engine.users.values()].find((user) => user.email === email)?.id ?? null;
    bob = userOf("bob@example.com");
    const cy = userOf("cy@example.com");
    const [alpha, beta, gamma, delta, old] = made as [string, string, string, string, string];
    // Alpha has Bob second on one task, so it is read whole and filtered.
    engine.seedTask(alpha, "a1", bob);
    engine.seedTask(alpha, "a2", cy);
    await world.ok(ADA, "POST", `/api/v1/tasks/projects/${alpha}/tasks`, { title: "a3", assignee_ids: [CY, BOB] });
    engine.seedTask(alpha, "a4", bob);
    // Beta holds more than one engine page of Bob's tasks.
    for (let n = 0; n < 210; n += 1) engine.seedTask(beta, `b${n}`, n % 2 === 0 ? bob : cy);
    engine.seedTask(gamma, "g1", cy);
    engine.seedTask(delta, "d1", bob);
    // An archived project is left out.
    engine.seedTask(old, "o1", bob);
    await world.ok(ADA, "PATCH", `/api/v1/tasks/projects/${old}`, { archived: true });
  });

  afterAll(async () => {
    await world?.stop();
  });

  test("projects read at once answer as the loop did: project order, then page order, every assignee", async () => {
    if (world === null) return;
    const engine = world.engine;
    // The first projects answer last.
    const [alpha, beta, gamma, delta] = made as [string, string, string, string];
    engine.delays.set(pages(alpha), 60).set(pages(beta), 30).set(pages(gamma), 0).set(pages(delta), 10);
    // What a loop over the open projects finds: each project's tasks in engine order where Bob is any assignee.
    const expected: string[] = [];
    for (const project of [alpha, beta, gamma, delta]) {
      const tasks = [...engine.tasks.values()]
        .filter((task) => task.projectId === project)
        .toSorted((a, b) => a.position - b.position);
      for (const task of tasks) {
        const list = await world.stored(task.id);
        if (task.userId === bob || (task.userId !== null && list.slice(1).includes(BOB))) expected.push(task.id);
      }
    }
    expect(expected.length).toBe(3 + 105 + 1);
    engine.mostAtOnce = 0;
    const found = await allMine(world, BOB);
    expect(found.map((task) => task.id)).toEqual(expected);
    for (const task of found) expect(task.assignee_ids).toContain(BOB);
    expect(engine.mostAtOnce).toBeGreaterThan(1);
    engine.delays.clear();
  });

  test("when projects fail, the first failing project in order gives the error", async () => {
    if (world === null) return;
    const engine = world.engine;
    const [alpha, , gamma] = made as [string, string, string];
    engine.delays.set(pages(alpha), 60).set(pages(gamma), 0);
    engine.failures.set(pages(gamma), 404);
    const [alone, gone] = await world.call(BOB, "GET", "/api/v1/tasks/mine");
    expect([alone, (gone.error as Json | undefined)?.code]).toEqual([404, "not_found"]);
    // Alpha fails later in time but comes first, so its error wins, as in a loop.
    engine.failures.set(pages(alpha), 500);
    const [status, body] = await world.call(BOB, "GET", "/api/v1/tasks/mine");
    expect([status, (body.error as Json | undefined)?.code]).toEqual([502, "tasks_engine_error"]);
    engine.failures.clear();
    engine.delays.clear();
  });

  test("a task's reads run at once and answer as before; the first read in order that fails gives the error", async () => {
    if (world === null) return;
    const engine = world.engine;
    const [alpha] = made as [string];
    const task = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${alpha}/tasks`, {
      title: "Read whole",
      assignee_ids: [BOB, CY],
    });
    const path = `/api/v1/tasks/items/${String(task.ref)}`;
    const before = await world.ok(BOB, "GET", path);
    // The first reads answer last.
    engine.delays
      .set(`GET /api/project/${alpha}`, 60)
      .set(`GET /api/label/task/${String(task.id)}`, 40)
      .set(`GET /api/external-link/task/${String(task.id)}`, 20)
      .set(`GET /api/activity/${String(task.id)}`, 0);
    engine.mostAtOnce = 0;
    expect(await world.ok(BOB, "GET", path)).toEqual(before);
    expect(engine.mostAtOnce).toBeGreaterThan(1);
    engine.failures.set(`GET /api/activity/${String(task.id)}`, 404);
    const [alone, gone] = await world.call(BOB, "GET", path);
    expect([alone, (gone.error as Json | undefined)?.code]).toEqual([404, "not_found"]);
    engine.failures.set(`GET /api/project/${alpha}`, 500);
    const [status, body] = await world.call(BOB, "GET", path);
    expect([status, (body.error as Json | undefined)?.code]).toEqual([502, "tasks_engine_error"]);
    engine.failures.clear();
    engine.delays.clear();
  });

  test("a task list reads its page and the labels at once; the page's error comes first", async () => {
    if (world === null) return;
    const engine = world.engine;
    const [, beta] = made as [string, string];
    const path = `/api/v1/tasks/projects/${beta}/tasks?limit=100`;
    const before = await world.ok(BOB, "GET", path);
    const labels = `GET /api/label/workspace/${engine.workspaceId()}`;
    engine.delays.set(pages(beta), 40).set(labels, 0);
    engine.mostAtOnce = 0;
    expect(await world.ok(BOB, "GET", path)).toEqual(before);
    expect(engine.mostAtOnce).toBe(2);
    engine.failures.set(labels, 404);
    expect((await world.call(BOB, "GET", path))[0]).toBe(404);
    engine.failures.set(pages(beta), 500);
    const [status, body] = await world.call(BOB, "GET", path);
    expect([status, (body.error as Json | undefined)?.code]).toEqual([502, "tasks_engine_error"]);
    engine.failures.clear();
    engine.delays.clear();
  });

  test("each person's project list is kept briefly, and a project write or an engine event forgets it", async () => {
    if (world === null) return;
    const engine = world.engine;
    const [alpha, beta] = made as [string, string];
    const lists = (): number => engine.calls.filter((call) => call === "GET /api/project").length;
    const columns = `/api/v1/tasks/projects/${alpha}/columns`;
    const first = await world.ok(BOB, "GET", columns);
    const read = lists();
    expect(await world.ok(BOB, "GET", columns)).toEqual(first);
    await world.ok(BOB, "GET", `/api/v1/tasks/projects/${alpha}`);
    expect(lists()).toBe(read);
    // Each person reads their own, since the engine answers with their rights.
    await world.ok(CY, "GET", columns);
    expect(lists()).toBe(read + 1);
    // A project write forgets every kept list, and the answer shows the write.
    const renamed = await world.ok(ADA, "PATCH", `/api/v1/tasks/projects/${beta}`, { description: "Renamed" });
    expect(renamed.description).toBe("Renamed");
    const after = lists();
    expect((await world.ok(BOB, "GET", `/api/v1/tasks/projects/${beta}`)).description).toBe("Renamed");
    expect(lists()).toBe(after + 1);
    // An engine event does too: a new task's event reaches the webhook.
    await world.ok(ADA, "POST", `/api/v1/tasks/projects/${alpha}/tasks`, { title: "Evented", assignee_ids: [BOB] });
    await engine.settled();
    const evented = lists();
    await world.ok(BOB, "GET", columns);
    expect(lists()).toBe(evented + 1);
  });

  test("a key the engine refuses is minted again once, and the new one is kept", async () => {
    if (world === null || bob === null) return;
    const engine = world.engine;
    const mints = (): number => engine.calls.filter((call) => call === "POST /api/auth/api-key/create").length;
    const before = (await allMine(world, BOB)).map((task) => task.id);
    const minted = mints();
    engine.revokeKeys(bob);
    expect((await allMine(world, BOB)).map((task) => task.id)).toEqual(before);
    expect(mints()).toBe(minted + 1);
    expect((await allMine(world, BOB)).map((task) => task.id)).toEqual(before);
    expect(mints()).toBe(minted + 1);
  });
});

/** Migration versions from a parity golden file (`migrations.json` is v0.2.5's record). */
function goldenVersions(file: string): Set<number> {
  const golden = JSON.parse(
    readFileSync(new URL(`../../../../tests/parity/golden/${file}`, import.meta.url), "utf8"),
  ) as { migrations: { version: number }[] };
  return new Set(golden.migrations.map((one) => one.version));
}

/** The migration versions of v0.2.5, which v0.3.0 kept unchanged. */
function v025Versions(): Set<number> {
  return goldenVersions("migrations.json");
}

/**
 * The migrations the TypeScript rewrite added on top of v0.2.5: the `v03/` entries of `migrations-added.json`
 * (the file also pins the other v0.3.0 additions, this feature's 12001 among them).
 */
function rewriteAddedVersions(): Set<number> {
  const golden = JSON.parse(
    readFileSync(new URL("../../../../tests/parity/golden/migrations-added.json", import.meta.url), "utf8"),
  ) as { migrations: { version: number; ref: string }[] };
  return new Set(golden.migrations.filter((one) => one.ref.startsWith("v03/")).map((one) => one.version));
}

describe("upgrade", () => {
  test("a v0.2.5 task's assignee becomes a list of one, and more can join", async () => {
    // The database as v0.2.5 left it: its own migrations only, no list table.
    const old = v025Versions();
    expect(old.has(12000)).toBe(true);
    expect(old.has(12001)).toBe(false);
    // What updating a v0.2.5 database adds: the rewrite's pinned migrations of these modules, then this feature's 12001.
    const rewrite = rewriteAddedVersions();
    expect(rewrite.has(12001)).toBe(false);
    let before: number[] = [];
    let later: number[] = [];
    const world = await World.start(async (temp) => {
      const db = await temp.connect();
      try {
        const specs = [peopleSpec(), notifySpec(), tasksSpec(), servicesSpec(), mentionsSpec()];
        const all = [...CORE.migrations, ...specs.flatMap((one) => one.migrations?.migrations ?? [])];
        const then = all.filter((one) => old.has(one.version));
        before = then.map((one) => one.version);
        later = all.filter((one) => !old.has(one.version)).map((one) => one.version);
        // Nothing but the rewrite's pinned additions and 12001 is new to a v0.2.5 database.
        expect(later.filter((version) => version !== 12001 && !rewrite.has(version))).toEqual([]);
        expect(later).toContain(12001);
        await runMigrations(db.sql, [new Migrator(then)]);
        const tables = (await db.sql.unsafe("SELECT to_regclass('omz.tasks_assignees')::text AS t")) as unknown as {
          t: string | null;
        }[];
        expect(tables[0]?.t).toBeNull();
      } finally {
        await db.close();
      }
    });
    if (world === null) return;
    try {
      // The later migrations (the rewrite's and 12001) ran on attach, after every v0.2.5 migration, which they left as
      // they were.
      const applied = (await world.state
        .db()
        .sql.unsafe("SELECT version FROM omz._sqlx_migrations ORDER BY version")) as unknown as { version: string }[];
      expect(applied.map((row) => Number(row.version))).toEqual([...before, ...later].toSorted((a, b) => a - b));
      for (const person of [ADA, BOB, CY]) await world.ok(person, "GET", "/api/v1/tasks/workspaces");
      const project = await world.ok(ADA, "POST", "/api/v1/tasks/projects", { name: "Legacy", key: "LEG" });
      // A task v0.2.5 made: the engine has its one assignee, the server no list.
      const made = await world.ok(ADA, "POST", `/api/v1/tasks/projects/${String(project.id)}/tasks`, {
        title: "From before",
        assignee_id: BOB,
      });
      await world.state.db().sql.unsafe("DELETE FROM omz.tasks_assignees");
      const read = await world.ok(ADA, "GET", `/api/v1/tasks/items/${String(made.ref)}`);
      expect([read.assignee_id, read.assignee_ids]).toEqual([BOB, [BOB]]);
      const listed = await world.ok(ADA, "GET", `/api/v1/tasks/projects/${String(project.id)}/tasks`);
      expect(listed.items?.[0]?.assignee_ids).toEqual([BOB]);
      expect(ids(await world.ok(BOB, "GET", "/api/v1/tasks/mine"))).toEqual([made.ref]);
      // Another person joins after them; Bob stays first.
      const more = await world.ok(ADA, "PUT", `/api/v1/tasks/items/${String(made.ref)}/assignees/${CY}`);
      expect([more.assignee_id, more.assignee_ids]).toEqual([BOB, [BOB, CY]]);
      expect(await world.stored(String(made.id))).toEqual([BOB, CY]);
    } finally {
      await world.stop();
    }
  });
});
