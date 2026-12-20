import { describe, expect, test } from "bun:test";

import { jsonText, parseJson } from "../../core/index.ts";
import {
  Directory,
  type Priority,
  activity,
  asI64,
  asU64,
  comment,
  creator,
  day,
  hit,
  isTaskRef,
  items,
  label,
  maybeText,
  priorityAsStr,
  priorityOf,
  project,
  staleCopies,
  status,
  task,
  timestamp,
  workspaceLabels,
} from "./model.ts";

const ADA = "00000000-0000-0000-0000-000000000ada";
const BOB = "00000000-0000-0000-0000-000000000b0b";
const NIL = "00000000-0000-0000-0000-000000000000";

function directory(): Directory {
  return new Directory([
    [ADA, "kAda"],
    [BOB, "kBob"],
  ]);
}

function engineLabels(): unknown[] {
  return [
    { id: "ws1", name: "bug", color: "#ff0000", taskId: null },
    { id: "ws2", name: "ui", color: "#00ff00" },
    { id: "c1", name: "bug", color: "#ff0000", taskId: "t1" },
    { id: "c2", name: "bug", color: "#FF0000", taskId: "t2" },
    { id: "c3", name: "bug", color: "#ff0000", taskId: "t2" },
    { id: "c4", name: "ui", color: "#0000ff", taskId: "t1" },
  ];
}

describe("model", () => {
  test("the directory maps both ways and rewrites mentions", () => {
    const people = directory();
    expect(people.person("kBob")).toBe(BOB);
    expect(people.user(ADA)).toBe("kAda");
    expect(people.person("kZed")).toBeNull();
    expect(people.user(NIL)).toBeNull();
    const omz = `hi @[Ada](person:${ADA})`;
    const engine = people.toEngine(omz);
    expect(engine).toContain('data-id="kAda"');
    expect(people.toOmz(engine)).toBe(omz);
  });

  test("priorities read and write the engine words", () => {
    const cases: [string, Priority][] = [
      ["no-priority", "no-priority"],
      ["low", "low"],
      ["medium", "medium"],
      ["high", "high"],
      ["urgent", "urgent"],
    ];
    for (const [text, priority] of cases) {
      expect(priorityOf(text)).toBe(priority);
      expect(priorityAsStr(priority)).toBe(text);
      expect(JSON.parse(JSON.stringify(priority))).toBe(text);
    }
    expect(priorityOf("asap")).toBe("no-priority");
  });

  test("tasks carry people keys labels and links", () => {
    const value = {
      id: "t1",
      number: 7,
      projectId: "p1",
      title: "Ship",
      description: 'for <span data-type="kaneo-mention" data-id="kAda">@Ada</span>',
      status: "in-progress",
      priority: "high",
      assigneeId: "kBob",
      userId: "kAda",
      startDate: "",
      dueDate: "2027-01-05T00:00:00.000Z",
      position: 2.5,
      createdAt: "2026-12-16T08:47:21.162Z",
      labels: [{ id: "l1", name: "bug", color: "#ff0000" }],
      externalLinks: [{ id: "x1", url: "https://example.com", title: "Spec" }],
    };
    const made = task(value, "LAU", directory());
    expect(made.ref).toBe("LAU-7");
    expect(JSON.parse(JSON.stringify(made)).ref).toBe("LAU-7");
    expect(made.number).toBe(7);
    expect(made.project_id).toBe("p1");
    expect(made.description).toBe(`for @[Ada](person:${ADA})`);
    expect(made.status).toBe("in-progress");
    expect(made.priority).toBe("high");
    expect([made.assignee_id, made.creator_id]).toEqual([BOB, null]);
    // The engine has one assignee; the list starts as that one person.
    expect(made.assignee_ids).toEqual([BOB]);
    const history = [
      { id: "a2", type: "status_changed", userId: "kBob", createdAt: "2026-12-16T09:00:00.000Z" },
      { id: "a1", type: "create", userId: "kAda", createdAt: "2026-12-16T08:47:21.162Z" },
    ];
    expect(creator(history, directory())).toBe(ADA);
    expect(creator([], directory())).toBeNull();
    expect(made.start_date).toBeNull();
    expect(made.due_date).toBe("2027-01-05");
    expect(made.labels).toEqual([label(value.labels[0])]);
    expect(made.links[0]?.title).toBe("Spec");
    expect(jsonText(made.position)).toBe("2.5");
    expect(made.created_at).toBe("2026-12-16T08:47:21.162Z");
    expect(made.updated_at).toBe(made.created_at);
    const bare = task({ id: "t2", assigneeId: "kZed", updatedAt: "u" }, "X", directory());
    expect([bare.assignee_id, bare.labels.length, bare.links.length]).toEqual([null, 0, 0]);
    expect(bare.assignee_ids).toEqual([]);
    // The engine answers a create with its task row, where the assignee is `userId` and there is no `assigneeId`.
    const created = task({ id: "t3", userId: "kBob" }, "X", directory());
    expect([created.assignee_id, created.assignee_ids]).toEqual([BOB, [BOB]]);
    const unassigned = task({ id: "t4", userId: "kBob", assigneeId: null }, "X", directory());
    expect([unassigned.assignee_id, unassigned.assignee_ids]).toEqual([null, []]);
    expect(bare.updated_at).toBe("u");
  });

  test("projects statuses comments activity and hits", () => {
    const made = project({
      id: "p",
      slug: "LAU",
      name: "Launch",
      icon: "Layout",
      description: null,
      archivedAt: "2026-12-01T00:00:00Z",
      createdAt: "c",
    });
    expect([made.key, made.description, made.archived]).toEqual(["LAU", "", true]);
    expect(project({ archivedAt: null }).archived).toBe(false);
    const column = status({ slug: "done", name: "Done", position: 3, isFinal: true });
    expect([column.id, column.position, column.is_final]).toEqual(["done", 3, true]);
    const said = comment(
      { id: "c", taskId: "t", userId: "kBob", content: "ok", createdAt: "a", updatedAt: "b" },
      directory(),
    );
    expect([said.author_id, said.body, said.updated_at]).toEqual([BOB, "ok", "b"]);
    const happened = activity(
      {
        id: "a",
        taskId: "t",
        type: "status_changed",
        userId: "kAda",
        content: null,
        eventData: { newStatus: "done" },
        createdAt: "d",
      },
      directory(),
    );
    expect([happened.kind, happened.actor_id, happened.body]).toEqual(["status_changed", ADA, null]);
    expect(happened.data).toEqual({ newStatus: "done" });
    const quiet = activity({ eventData: null, content: "hi" }, directory());
    expect([quiet.data, quiet.body]).toEqual([{}, "hi"]);
    const found = hit({
      id: "t",
      projectSlug: "LAU",
      taskNumber: 1,
      title: "First",
      projectId: "p",
      status: "to-do",
      priority: "medium",
    });
    expect([found.ref, found.priority]).toEqual(["LAU-1", "medium"]);
  });

  test("refs are told from ids and days from timestamps", () => {
    for (const reference of ["LAU-2", "A1-10"]) {
      expect(isTaskRef(reference)).toBe(true);
    }
    for (const id of ["cf0m5n1t530k8sco3jamhclf", "-2", "LAU-", "LA U-2", "LAU-2a", "LAU_X-1x"]) {
      expect(isTaskRef(id)).toBe(false);
    }
    expect(day({ d: "2027-01-05T00:00:00.000Z" }, "d")).toBe("2027-01-05");
    expect(day({ d: "short" }, "d")).toBeNull();
    expect(day({ d: null }, "d")).toBeNull();
    expect(timestamp("2027-01-05")).toBe("2027-01-05T00:00:00.000Z");
    for (const bad of ["2027-02-30", "2027-1-5", "tomorrow", "2027-01-05T00:00:00Z"]) {
      expect(timestamp(bad)).toBeNull();
    }
    expect(items([1, 2])).toHaveLength(2);
    expect(items(null)).toHaveLength(0);
    expect(maybeText({ a: "" }, "a")).toBeNull();
  });

  // Not a Rust case: chrono's `%Y-%m-%d` corners that are ten bytes long.
  test("days parse as chrono parses them", () => {
    expect(timestamp("2028-02-29")).toBe("2028-02-29T00:00:00.000Z");
    expect(timestamp("2100-02-29")).toBeNull();
    expect(timestamp("+2027-1-05")).toBe("2027-01-05T00:00:00.000Z");
    expect(timestamp(" 999-01-05")).toBe("0999-01-05T00:00:00.000Z");
    expect(timestamp("2027-01- 5")).toBe("2027-01-05T00:00:00.000Z");
    // The white space chrono skips is Rust's: U+0085 is skipped, U+FEFF is not.
    expect(timestamp("\ufeff7-01-05")).toBeNull();
    expect(timestamp("\u0085027-1-05")).toBe("0027-01-05T00:00:00.000Z");
    expect(timestamp("-027-01-05")).toBe("-0027-01-05T00:00:00.000Z");
    expect(timestamp("2027-13-05")).toBeNull();
    expect(timestamp("2027-00-05")).toBeNull();
    expect(day({ d: "2027-01-0é" }, "d")).toBeNull();
  });


  test("workspace labels count the tasks that carry them", () => {
    const found = workspaceLabels(engineLabels()).map((each) => [each.id, each.task_count]);
    expect(found).toEqual([
      ["ws1", 2],
      ["ws2", 1],
    ]);
  });

  test("stale copies are the ones not yet renamed or recoloured", () => {
    const all = engineLabels();
    expect(staleCopies(all, "bug", null)).toEqual(["c1", "c2", "c3"]);
    expect(staleCopies(all, "bug", ["bug", "#ff0000"])).toEqual([]);
    expect(staleCopies(all, "bug", ["bug", "#3366ff"])).toEqual(["c1", "c2", "c3"]);
    expect(staleCopies(all, "bug", ["defect", "#ff0000"])).toEqual(["c1", "c2", "c3"]);
    expect(staleCopies(all, "ui", ["ui", "#0000ff"])).toEqual([]);
    expect(staleCopies(all, "gone", null)).toEqual([]);
  });

  // Not a Rust case: what goes on the wire, field for field.
  test("tasks and labels serialize as serde does", () => {
    const made = task({ id: "t", number: 1, labels: [{ id: "l", name: "n", color: "#000000" }] }, "K", directory());
    expect(Object.keys(made)).toEqual([
      "id",
      "ref",
      "number",
      "project_id",
      "title",
      "description",
      "status",
      "priority",
      "assignee_id",
      "assignee_ids",
      "creator_id",
      "start_date",
      "due_date",
      "labels",
      "links",
      "position",
      "created_at",
      "updated_at",
    ]);
    expect(JSON.stringify(made.labels)).toBe('[{"id":"l","name":"n","color":"#000000"}]');
    expect(jsonText(made.position)).toBe("0.0");
    expect(jsonText(task({ position: 1000 }, "K", directory()).position)).toBe("1000.0");
    // Engine bodies are read as serde_json read them: `2.0` is an f64 marker, `7` an integer.
    const read = parseJson('{"position": 2.0, "number": 7}');
    expect(jsonText(task(read, "K", directory()).position)).toBe("2.0");
    expect(task(read, "K", directory()).ref).toBe("K-7");
    expect(task(parseJson('{"number": 7.0}'), "K", directory()).number).toBe(0);
  });

  test("numbers read by parseJson: whole floats and big integers", () => {
    // `parseJson` gives `1.0` as an `F64` and an integer past 2^53 as raw JSON, as serde's `Value` holds them.
    const big = parseJson(
      '{"position": 1.0, "number": 9223372036854775807, "taskNumber": 9007199254740993, "slug": "s", ' +
        '"totalPages": 18446744073709551615, "neg": -9223372036854775808, "one": 1.0, "u": 4}',
    ) as Record<string, unknown>;
    expect(asI64(big.number)).toBe(9_223_372_036_854_775_807n);
    expect(asI64(big.neg)).toBe(-9_223_372_036_854_775_808n);
    expect(asI64(big.one)).toBeNull();
    expect(asI64(big.u)).toBe(4);
    expect(asI64(big.totalPages)).toBeNull();
    expect(asU64(big.totalPages)).toBe(2 ** 64); // u64::MAX as the nearest number
    expect(asU64(big.one)).toBeNull();
    expect(asU64(big.neg)).toBeNull();
    expect(asU64(big.u)).toBe(4);
    const made = task(big, "K", directory());
    expect(made.ref).toBe("K-9223372036854775807");
    expect(jsonText({ number: made.number, position: made.position })).toBe(
      '{"number":9223372036854775807,"position":1.0}',
    );
    expect(hit(big).ref).toBe("-9007199254740993");
    // A column at `1.0` is no `i64` (serde's `as_i64`), so it sits at 0; a big one keeps its place exactly.
    expect(status(parseJson('{"slug": "a", "position": 1.0}')).position).toBe(0);
    expect(status(parseJson('{"slug": "a", "position": 9007199254740993}')).position).toBe(9_007_199_254_740_993n);
  });
});
