// Several assignees per task.
//
// The task engine (Kaneo 2.53) keeps one assignee per task. The module keeps the whole ordered list
// in `omz.tasks_assignees` and writes its first person to the engine. So the engine stays the source of truth
// for who comes first: its own filters, history and `task.assignee_changed` events keep working on that person.
//
// Reading a task joins the two: the engine's assignee first, then the people the list holds after it. A task
// the server never wrote a list for, such as every task made before v0.3.0, has the engine's assignee alone.

import { OmzError, type Sql } from "../../core/index.ts";
import type { Field } from "./api.ts";
import type { Task } from "./model.ts";

/** At most this many people on one task. */
export const MAX_ASSIGNEES = 20;

/**
 * Everyone a task is assigned to: `first`, the engine's assignee, then the others of `kept`, the list the server
 * last wrote. With no engine assignee there is nobody: the engine was unassigned, so the list is over too.
 * When the engine's assignee is not the list's first, someone changed it in the engine itself: that person takes
 * the first place, and the list's old first is gone.
 */
export function assigneesOf(first: string | null, kept: readonly string[]): string[] {
  if (first === null) return [];
  if (kept.length === 0) return [first];
  return [first, ...kept.slice(1).filter((person) => person !== first)];
}

/** Gives `task` the people of `kept`, the list the server last wrote, after its engine assignee. */
export function withAssignees(task: Task, kept: readonly string[]): Task {
  task.assignee_ids = assigneesOf(task.assignee_id, kept);
  return task;
}

/** The assignee fields of a task write. */
export interface Assigning {
  assignee_id?: Field<string>;
  assignee_ids?: string[] | null;
}

/**
 * The list a write asks for, in order and without repeats; `undefined` when it leaves the assignees as they are.
 * `assignee_ids` sets the list. `assignee_id` alone sets it to that one person, or to nobody for `null`, as it did
 * when a task had one assignee. With both, `assignee_id` must be the first of `assignee_ids` (`null` for none).
 */
export function wanted(input: Assigning): string[] | undefined {
  const ids = input.assignee_ids;
  const one = input.assignee_id;
  if (ids === null || ids === undefined) {
    if (one === undefined) return undefined;
    return one === null ? [] : [one];
  }
  const list = [...new Set(ids)];
  if (one !== undefined && one !== (list[0] ?? null)) {
    throw OmzError.field(
      "tasks_assignees_mismatch",
      "assignee_id",
      "Leave assignee_id out, or make it the first of assignee_ids",
    );
  }
  if (list.length > MAX_ASSIGNEES) {
    throw OmzError.field("tasks_too_many_assignees", "assignee_ids", `Choose at most ${MAX_ASSIGNEES} people`);
  }
  return list;
}

/** The field a refusal about the person names: the list when the write sent one. */
export function fieldOf(input: Assigning): "assignee_id" | "assignee_ids" {
  return input.assignee_ids === null || input.assignee_ids === undefined ? "assignee_id" : "assignee_ids";
}

/** The people newly in `after`, in its order. */
export function added(before: readonly string[], after: readonly string[]): string[] {
  return after.filter((person) => !before.includes(person));
}

/** The list the server last wrote for task `task`, in order; empty when it wrote none. */
export async function stored(sql: Sql, task: string): Promise<string[]> {
  const rows = (await sql.unsafe(
    "SELECT person_id FROM omz.tasks_assignees WHERE task_id = $1 ORDER BY position",
    [task],
  )) as unknown as { person_id: string }[];
  return rows.map((row) => row.person_id);
}

/** `stored` of each task in `tasks`, in one query. */
export async function storedFor(sql: Sql, tasks: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (tasks.length === 0) return out;
  const rows = (await sql.unsafe(
    "SELECT task_id, person_id FROM omz.tasks_assignees WHERE task_id = ANY($1::text[]) ORDER BY task_id, position",
    [[...new Set(tasks)]],
  )) as unknown as { task_id: string; person_id: string }[];
  for (const row of rows) {
    const list = out.get(row.task_id);
    if (list === undefined) out.set(row.task_id, [row.person_id]);
    else list.push(row.person_id);
  }
  return out;
}

/** Gives each of `tasks` its whole list of assignees. */
export async function fill(sql: Sql, tasks: Task[]): Promise<Task[]> {
  const lists = await storedFor(
    sql,
    tasks.map((task) => task.id),
  );
  for (const task of tasks) withAssignees(task, lists.get(task.id) ?? []);
  return tasks;
}

/** Keeps `list` as the assignees of task `task` in project `project`; an empty list keeps none. */
export async function write(sql: Sql, task: string, project: string, list: readonly string[]): Promise<void> {
  await sql.begin(async (tx) => {
    await tx.unsafe("DELETE FROM omz.tasks_assignees WHERE task_id = $1", [task]);
    for (const [position, person] of list.entries()) {
      await tx.unsafe(
        "INSERT INTO omz.tasks_assignees (task_id, project_id, person_id, position) VALUES ($1, $2, $3, $4)",
        [task, project, person, position],
      );
    }
  });
}

/** Forgets the list of task `task`, which is gone. */
export async function forget(sql: Sql, task: string): Promise<void> {
  await sql.unsafe("DELETE FROM omz.tasks_assignees WHERE task_id = $1", [task]);
}

/** Forgets the lists of every task of project `project`, which is gone. */
export async function forgetProject(sql: Sql, project: string): Promise<void> {
  await sql.unsafe("DELETE FROM omz.tasks_assignees WHERE project_id = $1", [project]);
}

/**
 * Whether `person` is on a task of `project` after its first place, where the engine cannot find them. Lists
 * filtered by them then read the project's tasks and match every assignee.
 */
export async function laterIn(sql: Sql, project: string, person: string): Promise<boolean> {
  const rows = await sql.unsafe(
    "SELECT 1 FROM omz.tasks_assignees WHERE person_id = $1 AND project_id = $2 AND position > 0 LIMIT 1",
    [person, project],
  );
  return rows.length > 0;
}

/** The projects where `laterIn` holds for `person`, in one query. */
export async function laterProjects(sql: Sql, person: string): Promise<Set<string>> {
  const rows = (await sql.unsafe(
    "SELECT DISTINCT project_id FROM omz.tasks_assignees WHERE person_id = $1 AND position > 0",
    [person],
  )) as unknown as { project_id: string }[];
  return new Set(rows.map((row) => row.project_id));
}
