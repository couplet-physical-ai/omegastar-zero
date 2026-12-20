/**
 * An in-memory stand-in for the `tasks.*` operations, the people directory and `/api/modules`,
 * for the tests and the visual QA mock. It follows contract/tasks.md; it is never part of the app bundle.
 */
import { COMMENTS, LABELS, ME, PEOPLE, PROJECTS, STATUSES, sampleTasks } from "./fixtures";
import { isAssigned } from "./state";
import type { Comment, Label, Link, Project, Task, TaskDraft, TaskEvent, TaskPatch } from "./types";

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
  const streams = new Set<(text: string) => void>();
  /** Sends a server-sent event to every open `/events` stream, as the server does after a change. */
  const emit = (name: string, data: TaskEvent | number) => {
    for (const write of streams) write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  };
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
    // As the server: `assignee_ids` sets the list, `assignee_id` alone makes it that one person.
    // A task without the list is one a server before 0.3.0 sent, which keeps one assignee.
    if (task.assignee_ids === undefined) {
      if (patch.assignee_id !== undefined) next.assignee_id = patch.assignee_id;
    } else {
      if (patch.assignee_ids !== undefined) next.assignee_ids = [...new Set(patch.assignee_ids)];
      else if (patch.assignee_id !== undefined) next.assignee_ids = patch.assignee_id ? [patch.assignee_id] : [];
      next.assignee_id = next.assignee_ids?.[0] ?? null;
    }
    if (patch.start_date !== undefined) next.start_date = patch.start_date;
    if (patch.due_date !== undefined) next.due_date = patch.due_date;
    if (patch.label_ids !== undefined) next.labels = labels.filter((label) => patch.label_ids?.includes(label.id));
    return next;
  }

  const counted = (label: Label): Label => ({ ...label, task_count: tasks.filter((task) => task.labels.some((one) => one.id === label.id)).length });

  /** `PATCH` and `DELETE /workspaces/{id}/labels/{label}`: a rename or recolour reaches the tasks that carry it, a delete takes it off them. */
  function labelRoute(method: string, id: string, body: unknown): MockAnswer {
    const label = labels.find((one) => one.id === id);
    if (!label) return fail(404, "not_found", "No such label.");
    const onTasks = (change: (list: Label[]) => Label[]) => {
      tasks = tasks.map((task) => (task.labels.some((one) => one.id === id) ? { ...task, labels: change(task.labels) } : task));
    };
    if (method === "DELETE") {
      labels = labels.filter((one) => one.id !== id);
      onTasks((list) => list.filter((one) => one.id !== id));
      return ok(null, 204);
    }
    const patch = body as { name?: string; color?: string };
    if (patch.name !== undefined && labels.some((one) => one.id !== id && one.name === patch.name)) return fail(409, "label_exists", `there is already a label ${patch.name}`);
    const saved = { ...label, ...patch };
    labels = labels.map((one) => (one.id === id ? saved : one));
    onTasks((list) => list.map((one) => (one.id === id ? saved : one)));
    return ok(counted(saved));
  }

  function tasksRoute(method: string, path: string, body: unknown): MockAnswer {
    const rest = path.slice("/api/v1/tasks/".length).split("/").map(decodeURIComponent);
    const [head, id, tail] = rest;
    if (method === "GET" && head === "workspaces" && rest.length === 1) return items([{ id: "w-1", name: "Everyone" }]);
    if (head === "workspaces" && tail === "labels" && rest[3]) return labelRoute(method, rest[3], body);
    if (head === "workspaces" && tail === "labels") {
      if (method === "GET") return items(labels.map(counted));
      const draft = body as { name: string; color: string };
      if (labels.some((label) => label.name === draft.name)) return fail(409, "label_exists", `there is already a label ${draft.name}`);
      const label = { id: `l-${counter++}`, name: draft.name, color: draft.color };
      labels = [...labels, label];
      return ok(label, 201);
    }
    if (method === "GET" && head === "mine") return items(tasks.filter((task) => isAssigned(task, ME)));
    if (head === "projects" && rest.length === 1) {
      if (method === "GET") return items(projects);
      const draft = body as { name: string; key: string; description?: string };
      if (projects.some((project) => project.key === draft.key)) return fail(409, "project_key_taken", `another project has the key ${draft.key}`);
      const project: Project = { id: `pr-${counter++}`, key: draft.key, name: draft.name, icon: "", description: draft.description ?? "", archived: false, created_at: now() };
      projects = [...projects, project];
      return ok(project, 201);
    }
    if (head === "projects" && id) {
      const project = projects.find((one) => one.id === id);
      if (!project) return fail(404, "not_found", "No such project.");
      if (method === "GET" && !tail) return ok(project);
      if (method === "DELETE" && !tail) {
        if (!admin) return fail(403, "forbidden", "Needs tasks:admin.");
        projects = projects.filter((one) => one.id !== id);
        tasks = tasks.filter((task) => task.project_id !== id);
        return ok(null, 204);
      }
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
          assignee_ids: [],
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
      if (method === "DELETE" && tail === "links" && rest[3]) {
        if (!task.links.some((link) => link.id === rest[3])) return fail(404, "not_found", "No such link.");
        tasks = tasks.map((one) => (one.id === task.id ? { ...one, links: one.links.filter((link) => link.id !== rest[3]) } : one));
        return ok(null, 204);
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

  /** Plays the server's `/events` stream: what `emit` sends, until the returned function runs. */
  function stream(write: (text: string) => void): () => void {
    streams.add(write);
    return () => streams.delete(write);
  }

  /** Writes as someone else would, without the app asking: a task saved, a comment added, a label made. */
  const elsewhere = {
    saveTask: (ref: string, patch: TaskPatch) => {
      const task = findTask(ref);
      if (task) tasks = tasks.map((one) => (one.id === task.id ? writeTask(one, patch) : one));
    },
    addComment: (ref: string, author: string, text: string) => {
      const task = findTask(ref);
      if (task) comments = [...comments, { id: `c-${counter++}`, task_id: task.id, author_id: author, body: text, created_at: now(), updated_at: now() }];
    },
    addLabel: (name: string) => {
      labels = [...labels, { id: `l-${counter++}`, name, color: "#5b6b7a" }];
    },
    /** Serves the task as a server before 0.3.0 did: one assignee, no `assignee_ids`. */
    asOldServer: (ref: string) => {
      tasks = tasks.map((one) => {
        if (one.ref !== ref) return one;
        const { assignee_ids: _list, ...rest } = one;
        return rest;
      });
    },
    addLink: (ref: string, link: Link) => {
      const task = findTask(ref);
      if (task) tasks = tasks.map((one) => (one.id === task.id ? { ...one, links: [...one.links, link] } : one));
    },
  };

  return {
    handle,
    log,
    stream,
    emit,
    elsewhere,
    tasks: () => tasks,
    projects: () => projects,
    labels: () => labels,
  };
}
