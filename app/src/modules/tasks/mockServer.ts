/**
 * An in-memory stand-in for the `tasks.*` operations, the people directory and `/api/modules`,
 * for the tests and the visual QA mock. It follows contract/tasks.md; it is never part of the app bundle.
 */
import { COMMENTS, LABELS, ME, PEOPLE, PROJECTS, STATUSES, sampleTasks } from "./fixtures";
import type { Comment, Label, Project, Task, TaskDraft, TaskPatch } from "./types";

/** `on`: Tasks runs. `off`: installed but switched off. `absent`: not installed. `engine`: on, engine down. */
export type MockMode = "on" | "off" | "absent" | "engine" | "empty";

export interface MockAnswer {
  status: number;
  body: unknown;
}

export interface MockRequest {
  method: string;
  path: string;
  body: unknown;
}

const OTHER_MODULES = ["people", "docs", "notify", "mentions"];

const ok = (body: unknown, status = 200): MockAnswer => ({ status, body });
const fail = (status: number, code: string, message: string): MockAnswer => ({ status, body: { error: { code, message } } });
const now = () => new Date().toISOString();
const items = <T>(list: T[]) => ok({ items: list, next_cursor: null });

export function createTasksMock({ today, mode = "on", admin = true }: { today: string; mode?: MockMode; admin?: boolean }) {
  let tasks: Task[] = mode === "empty" ? [] : sampleTasks(today);
  let projects: Project[] = mode === "empty" ? [] : PROJECTS.map((project) => ({ ...project }));
  let labels: Label[] = LABELS.map((label) => ({ ...label }));
  let comments: Comment[] = COMMENTS.map((comment) => ({ ...comment }));
  let counter = 100;
  const log: MockRequest[] = [];
  const me = { id: ME, email: "sam@example.org", name: "Sam Rivera", roles: admin ? ["admin"] : ["member"], permissions: [], photo_url: null };

  const findTask = (key: string) => tasks.find((task) => task.ref === key || task.id === key);

  function modules(): MockAnswer {
    const list = OTHER_MODULES.map((id) => ({ id, name: id[0]?.toUpperCase() + id.slice(1), enabled: true, kind: "built_in" }));
    if (mode !== "absent") list.unshift({ id: "tasks", name: "Tasks", enabled: mode !== "off", kind: "built_in" });
    return ok({ items: list });
  }

  function writeTask(task: Task, patch: TaskPatch): Task {
    const next: Task = { ...task, updated_at: now() };
    if (patch.title !== undefined) next.title = patch.title;
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.status !== undefined) next.status = patch.status;
    if (patch.priority !== undefined) next.priority = patch.priority;
    if (patch.assignee_id !== undefined) next.assignee_id = patch.assignee_id;
    if (patch.due_date !== undefined) next.due_date = patch.due_date;
    if (patch.label_ids !== undefined) next.labels = labels.filter((label) => patch.label_ids?.includes(label.id));
    return next;
  }

  function tasksRoute(method: string, path: string, body: unknown): MockAnswer {
    const rest = path.slice("/api/v1/tasks/".length).split("/").map(decodeURIComponent);
    const [head, id, tail] = rest;
    if (method === "GET" && head === "workspaces" && rest.length === 1) return items([{ id: "w-1", name: "Everyone" }]);
    if (head === "workspaces" && tail === "labels") {
      if (method === "GET") return items(labels);
      const draft = body as { name: string; color: string };
      const label = { id: `l-${counter++}`, name: draft.name, color: draft.color };
      labels = [...labels, label];
      return ok(label, 201);
    }
    if (method === "GET" && head === "mine") return items(tasks.filter((task) => task.assignee_id === ME));
    if (head === "projects" && rest.length === 1) {
      if (method === "GET") return items(projects);
      const draft = body as { name: string; key: string; description?: string };
      if (projects.some((project) => project.key === draft.key)) return fail(409, "conflict", `A project already uses the key ${draft.key}.`);
      const project: Project = { id: `pr-${counter++}`, key: draft.key, name: draft.name, icon: "", description: draft.description ?? "", archived: false, created_at: now() };
      projects = [...projects, project];
      return ok(project, 201);
    }
    if (head === "projects" && id) {
      const project = projects.find((one) => one.id === id);
      if (!project) return fail(404, "not_found", "No such project.");
      if (method === "GET" && !tail) return ok(project);
      if (method === "GET" && tail === "columns") return items(STATUSES);
      if (method === "GET" && tail === "tasks") return items(tasks.filter((task) => task.project_id === id));
      if (method === "POST" && tail === "tasks") {
        const draft = body as TaskDraft;
        const number = Math.max(0, ...tasks.filter((task) => task.project_id === id).map((task) => task.number)) + 1;
        const base: Task = {
          id: `t-${project.key}-${number}`,
          ref: `${project.key}-${number}`,
          number,
          project_id: id,
          title: draft.title,
          description: "",
          status: STATUSES[0]?.id ?? "to-do",
          priority: "no-priority",
          assignee_id: null,
          creator_id: ME,
          start_date: null,
          due_date: null,
          labels: [],
          links: [],
          position: number,
          created_at: now(),
          updated_at: now(),
        };
        const task = writeTask(base, draft);
        tasks = [...tasks, task];
        return ok(task, 201);
      }
    }
    if (head === "items" && id) {
      const task = findTask(id);
      if (!task) return fail(404, "not_found", "No such task.");
      if (tail === "comments") {
        if (method === "GET") return items(comments.filter((comment) => comment.task_id === task.id));
        const comment: Comment = { id: `c-${counter++}`, task_id: task.id, author_id: ME, body: (body as { body: string }).body, created_at: now(), updated_at: now() };
        comments = [...comments, comment];
        return ok(comment, 201);
      }
      if (method === "GET") return ok(task);
      if (method === "PATCH") {
        const saved = writeTask(task, body as TaskPatch);
        tasks = tasks.map((one) => (one.id === task.id ? saved : one));
        return ok(saved);
      }
      if (method === "DELETE") {
        tasks = tasks.filter((one) => one.id !== task.id);
        comments = comments.filter((comment) => comment.task_id !== task.id);
        return ok(null, 204);
      }
    }
    if (method === "DELETE" && head === "comments" && id) {
      comments = comments.filter((comment) => comment.id !== id);
      return ok(null, 204);
    }
    return fail(404, "not_found", `No route ${method} ${path}`);
  }

  function handle(method: string, url: string, body?: unknown): MockAnswer {
    const parsed = new URL(url, "http://mock.local");
    const path = parsed.pathname;
    log.push({ method, path: `${path}${parsed.search}`, body });
    if (path === "/api/me") return ok(me);
    if (path === "/api/modules") return modules();
    if (path === "/api/v1/people") {
      const q = (parsed.searchParams.get("q") ?? "").toLowerCase();
      return items(PEOPLE.filter((person) => !q || `${person.name} ${person.email}`.toLowerCase().includes(q)));
    }
    if (path.startsWith("/api/v1/people/")) {
      const person = PEOPLE.find((one) => one.id === decodeURIComponent(path.split("/")[4] ?? ""));
      return person ? ok(person) : fail(404, "not_found", "No such person.");
    }
    if (path === "/api/v1/mentions/search") {
      const q = (parsed.searchParams.get("q") ?? "").toLowerCase();
      return items(
        PEOPLE.filter((person) => person.name.toLowerCase().includes(q)).map((person) => ({
          kind: "person",
          id: person.id,
          label: person.name,
          detail: person.email,
          url: `/people/${person.id}`,
          markup: `@[${person.name}](person:${person.id})`,
        })),
      );
    }
    if (path.startsWith("/api/v1/tasks/")) {
      if (mode === "off" || mode === "absent") return fail(404, "not_found", "Tasks is not on.");
      if (mode === "engine") return fail(503, "tasks_not_set_up", "The task engine is not reachable.");
      return tasksRoute(method, path, body);
    }
    return fail(404, "not_found", `No route ${method} ${path}`);
  }

  return {
    handle,
    log,
    tasks: () => tasks,
  };
}
