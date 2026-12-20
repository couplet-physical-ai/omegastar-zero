// Tests of crates/omz-tasks/src/api.rs, `mod tests`.

import { describe, expect, test } from "bun:test";

import { deserializeJsonText, OmzError } from "../../core/index.ts";
import {
  ADMIN,
  READ,
  LabelPatchSchema,
  type Listing,
  NewCommentSchema,
  NewLabelSchema,
  NewLinkSchema,
  NewProjectSchema,
  NewTaskSchema,
  ProjectPatchSchema,
  type TaskPatch,
  TaskPatchSchema,
  WRITE,
  changes,
  colorOf,
  fieldIsAbsent,
  keyOf,
  keyTaken,
  mayRead,
  mayWrite,
  nameOf,
  pendingDeletion,
  relabel,
  sameWorkspace,
  slice,
  sliceOr,
  tasksCall,
  titleOf,
} from "./api.ts";
import { Directory, type Label } from "./model.ts";
import { type TasksQuery, TasksQuerySchema, sortOrderEngine, taskSortEngine, type TaskSort } from "./params.ts";

/** `Uuid::from_u128(n)`. */
function uuidOf(n: number): string {
  const hex = n.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const NIL = uuidOf(0);

/** The rights rules of `omz_core::Actor`: a signed-in user with `roles`, or nobody. */
class TestActor {
  constructor(private readonly roles: readonly string[] | null) {}

  can(permission: string): boolean {
    return this.roles !== null && this.roles.some((role) => role === "admin" || role === permission);
  }

  require(permission: string): void {
    if (this.can(permission)) return;
    if (this.roles === null) throw OmzError.unauthorized();
    throw OmzError.forbidden(permission);
  }
}

function user(roles: readonly string[]): TestActor {
  return new TestActor(roles);
}

const ANONYMOUS = new TestActor(null);

/** The error `run` throws. */
function thrown(run: () => unknown): OmzError {
  try {
    run();
  } catch (error) {
    if (error instanceof OmzError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

function code(error: OmzError): string {
  return error.body().error.code;
}

function fields(error: OmzError): string[] {
  return Object.keys(error.body().error.fields ?? {});
}

/** `serde_json::from_value::<TaskPatch>`. */
function patchOf(json: unknown): TaskPatch {
  return deserializeJsonText(JSON.stringify(json), TaskPatchSchema);
}

function calls(patch: TaskPatch, description: string | null, assignee: string | null): string[] {
  return changes("t1", patch, description, assignee).map((call) => call.line());
}

/** `serde_json::from_value::<TasksQuery>`. */
function query(json: unknown): TasksQuery {
  return deserializeJsonText(JSON.stringify(json), TasksQuerySchema);
}

function label(id: string, name: string): Label {
  return { id, name, color: "#ff0000" };
}

describe("api", () => {
  test("rights include the lesser ones", () => {
    for (const roles of [[READ], [WRITE], [ADMIN]]) {
      expect(() => mayRead(user(roles))).not.toThrow();
    }
    expect(() => mayWrite(user([WRITE]))).not.toThrow();
    expect(() => mayWrite(user([ADMIN]))).not.toThrow();
    expect(thrown(() => mayWrite(user([READ]))).kind).toBe("forbidden");
    expect(thrown(() => mayRead(user([]))).kind).toBe("forbidden");
    expect(thrown(() => mayRead(ANONYMOUS)).kind).toBe("unauthorized");
  });

  test("keys are checked", () => {
    expect(keyOf(" lau2 ")).toBe("LAU2");
    expect(keyOf("ab")).toBe("AB");
    expect(keyOf("ABCDEFGHIJ")).toBe("ABCDEFGHIJ");
    for (const wrong of ["", "A", "1AB", "AB-C", "ABCDEFGHIJK"]) {
      expect(code(thrown(() => keyOf(wrong)))).toBe("invalid_key");
      expect(fields(thrown(() => keyOf(wrong)))).toEqual(["key"]);
    }
  });

  test("names, titles and colours are checked", () => {
    expect(nameOf("  Launch ")).toBe("Launch");
    expect(code(thrown(() => nameOf(" ")))).toBe("invalid_name");
    expect(fields(thrown(() => nameOf(" ")))).toEqual(["name"]);
    expect(titleOf(" Ship ")).toBe("Ship");
    expect(code(thrown(() => titleOf("")))).toBe("invalid_title");
    expect(fields(thrown(() => titleOf("")))).toEqual(["title"]);
    expect(colorOf("#3366FF")).toBe("#3366ff");
    for (const wrong of ["3366ff", "#3366f", "#3366fg", "#3366ff0", ""]) {
      expect(code(thrown(() => colorOf(wrong)))).toBe("invalid_color");
      expect(fields(thrown(() => colorOf(wrong)))).toEqual(["color"]);
    }
  });

  test("sorts name the engine fields", () => {
    const sorts: [TaskSort, string][] = [
      ["created_at", "createdAt"],
      ["priority", "priority"],
      ["due_date", "dueDate"],
      ["position", "position"],
      ["title", "title"],
      ["number", "number"],
    ];
    for (const [sort, field] of sorts) {
      expect(taskSortEngine(sort)).toBe(field);
    }
    expect([sortOrderEngine("asc"), sortOrderEngine("desc")]).toEqual(["asc", "desc"]);
  });

  test("pages follow the cursor", () => {
    const all = [0, 1, 2, 3, 4];
    const first: Listing = { limit: 2, cursor: null };
    let [page, next] = slice(all, first);
    expect(page).toEqual([0, 1]);
    [page, next] = slice(all, { limit: 2, cursor: next });
    expect(page).toEqual([2, 3]);
    [page, next] = slice(all, { limit: 2, cursor: next });
    expect([page, next]).toEqual([[4], null]);
    [page, next] = slice(all, {});
    expect([page.length, next]).toEqual([5, null]);
    const wrong: Listing = { limit: null, cursor: "!" };
    expect(code(thrown(() => slice(all, wrong)))).toBe("invalid_cursor");
  });

  test("patches tell null from absent", () => {
    const patch = patchOf({ assignee_id: null, due_date: "2027-01-31" });
    expect(patch.assignee_id).toBeNull();
    expect(patch.due_date).toBe("2027-01-31");
    expect(fieldIsAbsent(patch.start_date)).toBe(true);
    expect(patch.label_ids ?? null).toBeNull();
    expect(() => patchOf({ colour: 1 })).toThrow();
  });

  test("patches become one engine call per field", () => {
    expect(calls(patchOf({}), null, null).length).toBe(0);
    const patch = patchOf({
      title: " New ",
      status: "done",
      priority: "high",
      assignee_id: null,
      due_date: null,
      start_date: "2027-01-02",
    });
    const made = calls(patch, "text", null);
    expect(made.length).toBe(7);
    const expected: [string, string][] = [
      ["task/title/t1", '"title":"New"'],
      ["task/description/t1", '"description":"text"'],
      ["task/status/t1", '"status":"done"'],
      ["task/priority/t1", '"priority":"high"'],
      ["task/assignee/t1", '"userId":""'],
      ["task/due-date/t1", '"dueDate":""'],
      ["task/t1", '"startDate":"2027-01-02T00:00:00.000Z"'],
    ];
    expected.forEach(([path, body], index) => {
      const call = made[index] ?? "";
      expect(call).toContain(path);
      expect(call).toContain(body);
    });
    const assigned = patchOf({ assignee_id: NIL, due_date: "2027-02-03", start_date: null });
    const again = calls(assigned, null, "kBob");
    expect(again[0]).toContain('"userId":"kBob"');
    expect(again[1]).toContain('"dueDate":"2027-02-03T00:00:00.000Z"');
    expect(again[2]).toContain('"startDate":null');
    const wrongs: [unknown, string][] = [
      [{ title: " " }, "title"],
      [{ due_date: "soon" }, "due_date"],
      [{ start_date: "2027-13-01" }, "start_date"],
    ];
    for (const [wrong, field] of wrongs) {
      const bad = patchOf(wrong);
      expect(fields(thrown(() => changes("t1", bad, null, null)))).toEqual([field]);
    }
  });

  test("label ids replace the set and fields tell null from absent", () => {
    const patch = patchOf({ label_ids: ["l1", "l2"], start_date: null });
    expect(patch.label_ids).toEqual(["l1", "l2"]);
    expect(patch.start_date).toBeNull();
    expect(fieldIsAbsent(patch.due_date)).toBe(true);
    expect(fieldIsAbsent(patch.start_date)).toBe(false);
  });

  test("engine conflicts on project writes name the key", () => {
    const taken = keyTaken("LAU")(OmzError.conflict("tasks_conflict", "x"));
    expect(taken).toBeInstanceOf(OmzError);
    const conflict = taken as OmzError;
    expect([conflict.kind, conflict.code]).toEqual(["conflict", "project_key_taken"]);
    expect(conflict.message).toContain("LAU");
    const other = keyTaken("LAU")(OmzError.notFound("project")) as OmzError;
    expect([other.kind, other.what]).toEqual(["not_found", "project"]);
  });

  test("only the one workspace is known", () => {
    expect(() => sameWorkspace("w1", null)).not.toThrow();
    expect(() => sameWorkspace("w1", "w1")).not.toThrow();
    const error = thrown(() => sameWorkspace("w1", "w2"));
    expect([error.kind, error.what]).toEqual(["not_found", "workspace"]);
  });

  test("lists without a limit take the given one", () => {
    const all = Array.from({ length: 250 }, (_, index) => index);
    const [page, next] = sliceOr(all, {}, 200);
    expect([page.length, page.at(-1)]).toEqual([200, 199]);
    const [rest, end] = sliceOr(all, { limit: null, cursor: next }, 200);
    expect([rest.length, end]).toEqual([50, null]);
    const [few] = sliceOr(all, { limit: 3, cursor: null }, 200);
    expect(few).toEqual([0, 1, 2]);
  });

  test("task lists ask the engine for one filtered page", () => {
    const directory = new Directory([[uuidOf(0xb0b), "kBob"]]);
    const line = (json: unknown, page: number): string | null => {
      const call = tasksCall("p1", query(json), page, directory);
      return call === null ? null : `${call.line()} ${call.pairs()}`;
    };
    const plain = line({}, 1) ?? "";
    expect(plain.startsWith("GET task/tasks/p1")).toBe(true);
    expect(plain).toContain('("page", "1")');
    expect(plain).toContain('("limit", "50")');
    const full =
      line(
        {
          status: "done",
          priority: "high",
          assignee_id: uuidOf(0xb0b),
          due_before: "2027-02-01",
          due_after: "2027-01-01",
          sort: "due_date",
          order: "desc",
          limit: 500,
        },
        3,
      ) ?? "";
    for (const part of [
      '("page", "3")',
      '("limit", "100")',
      '("status", "done")',
      '("priority", "high")',
      '("assigneeId", "kBob")',
      '("dueBefore", "2027-02-01T00:00:00.000Z")',
      '("dueAfter", "2027-01-01T00:00:00.000Z")',
      '("sortBy", "dueDate")',
      '("sortOrder", "desc")',
    ]) {
      expect(full).toContain(part);
    }
    expect(line({ assignee_id: uuidOf(7) }, 1)).toBeNull();
    expect(() => tasksCall("p1", query({ due_before: "soon" }), 1, directory)).toThrow();
  });

  test("task label copies take the picked label ids", () => {
    const onTask = [label("copy1", "bug"), label("copy2", "gone")];
    relabel(onTask, [label("ws1", "bug"), label("ws2", "ui")]);
    expect(onTask).toEqual([label("ws1", "bug"), label("copy2", "gone")]);
  });

  test("only a pending deletion asks for another round", () => {
    expect(pendingDeletion({ id: "l1", pendingDeletion: true })).toBe(true);
    for (const done of [
      { id: "l1" },
      { id: "l1", pendingDeletion: false },
      { id: "l1", pendingDeletion: "true" },
      null,
    ]) {
      expect(pendingDeletion(done)).toBe(false);
    }
  });
});

/** `value` as JSON text, read through `schema` as serde_json reads a body. */
const read = (schema: Parameters<typeof deserializeJsonText>[1], value: unknown): unknown =>
  deserializeJsonText(JSON.stringify(value), schema);

describe("body schemas with their OpenAPI descriptions", () => {
  test("still take a left-out or null Option as None", () => {
    expect(read(NewProjectSchema, { name: "n", key: "K1", icon: null, workspace_id: null, description: null })).toEqual({
      name: "n",
      key: "K1",
    });
    expect(read(ProjectPatchSchema, { key: null, archived: null })).toEqual({});
    expect(read(ProjectPatchSchema, { archived: false })).toEqual({ archived: false });
    expect(
      read(NewTaskSchema, { title: "t", description: null, status: null, priority: null, due_date: null, label_ids: null }),
    ).toEqual({ title: "t" });
    expect(read(NewTaskSchema, { title: "t", priority: "urgent", label_ids: ["a"] })).toEqual({
      title: "t",
      priority: "urgent",
      label_ids: ["a"],
    });
    expect(read(LabelPatchSchema, { color: null })).toEqual({});
    expect(read(NewLinkSchema, { url: "https://example.com", title: null })).toEqual({ url: "https://example.com" });
    expect(read(NewCommentSchema, { body: "b" })).toEqual({ body: "b" });
    expect(read(NewLabelSchema, { name: "n", color: "#123456" })).toEqual({ name: "n", color: "#123456" });
    expect(() => read(NewCommentSchema, {})).toThrow();
    expect(() => read(NewLabelSchema, { name: "n" })).toThrow();
    expect(() => read(NewLinkSchema, { url: "u", colour: 1 })).toThrow();
  });

  test("the patch's `Field` keeps left out, null and a value apart", () => {
    const absent = read(TaskPatchSchema, {}) as TaskPatch;
    expect([absent.assignee_id, absent.due_date, absent.start_date]).toEqual([undefined, undefined, undefined]);
    expect(fieldIsAbsent(absent.assignee_id)).toBe(true);
    const nulls = read(TaskPatchSchema, { assignee_id: null, due_date: null, start_date: null }) as TaskPatch;
    expect([nulls.assignee_id, nulls.due_date, nulls.start_date]).toEqual([null, null, null]);
    expect(fieldIsAbsent(nulls.assignee_id)).toBe(false);
    const values = read(TaskPatchSchema, {
      assignee_id: "0190B7A2-6C4E-7A00-8000-0000000000B1",
      due_date: "2027-01-31",
      start_date: "2027-01-01",
      description: null,
      status: null,
      label_ids: null,
    }) as TaskPatch;
    expect(values).toEqual({
      assignee_id: "0190b7a2-6c4e-7a00-8000-0000000000b1",
      due_date: "2027-01-31",
      start_date: "2027-01-01",
    });
  });
});
