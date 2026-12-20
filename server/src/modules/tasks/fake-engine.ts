// A stand-in for the task engine in tests: the part of Kaneo 2.53's HTTP API the module calls, and its signed
// project webhooks. It answers with Kaneo's own shapes, read from its source at v2.53.0.
// There is no K3s where the tests run, so the real engine cannot start; nothing in the server imports this file.
//
// What it keeps to: a task has one assignee (`task.assignee_id`, `userId` in a task row, `assigneeId` too
// in reads and lists). A create answers the bare task row, a read the row joined with its assignee. List pages group
// tasks by column. `PUT /task/assignee/{id}` with an empty `userId` unassigns. Events reach the webhook
// after the answer, signed with HMAC-SHA256 in `X-Kaneo-Signature`.

import { createHmac, randomUUID } from "node:crypto";

type Json = Record<string, unknown>;

interface User {
  id: string;
  name: string;
  email: string;
  password: string | null;
}

interface Project {
  id: string;
  name: string;
  slug: string;
  icon: string;
  description: string;
  workspaceId: string;
  isPublic: boolean;
  archivedAt: string | null;
  createdAt: string;
  counter: number;
}

interface Task {
  id: string;
  projectId: string;
  position: number;
  number: number;
  userId: string | null;
  title: string;
  description: string;
  status: string;
  priority: string;
  startDate: string | null;
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Hook {
  webhookUrl: string;
  secret: string;
  events: Record<string, boolean>;
}

const COLUMNS = [
  { slug: "to-do", name: "To Do", isFinal: false },
  { slug: "in-progress", name: "In Progress", isFinal: false },
  { slug: "in-review", name: "In Review", isFinal: false },
  { slug: "done", name: "Done", isFinal: true },
];

const EVENT_KEYS: Record<string, string> = {
  "task.created": "taskCreated",
  "task.status_changed": "taskStatusChanged",
  "task.assignee_changed": "taskAssigneeChanged",
  "task.comment_created": "taskCommentCreated",
};

const refuse = (status: number, message: string): Response => Response.json({ message }, { status });

/** One fake engine on a port of its own; `stop` ends it. */
export class FakeKaneo {
  readonly users = new Map<string, User>();
  readonly tasks = new Map<string, Task>();
  readonly projects = new Map<string, Project>();
  readonly hooks = new Map<string, Hook>();
  readonly activity: Json[] = [];
  readonly comments: Json[] = [];
  /** Workspaces and their member user ids. */
  readonly workspaces = new Map<string, { id: string; name: string; slug: string; members: Set<string> }>();
  /** Every call, `METHOD /path`, for tests that count them. */
  readonly calls: string[] = [];
  /** How long a call waits before it answers, in ms by `METHOD /path` as `calls` records it. */
  readonly delays = new Map<string, number>();
  /** The status a call fails with, by `METHOD /path`. */
  readonly failures = new Map<string, number>();
  /** The most delayed calls that were waiting at once. */
  mostAtOnce = 0;
  private waitingNow = 0;
  private readonly bearers = new Map<string, string>();
  private readonly deliveries = new Set<Promise<void>>();
  private systemUser: string | null = null;
  private clock = Date.parse("2027-01-04T09:00:00.000Z");
  private server: ReturnType<typeof Bun.serve> | null = null;

  /** Starts it on `port` (any free one by default) and answers its root URL. */
  start(port = 0): string {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch: (request) => this.answer(request),
    });
    return this.url();
  }

  url(): string {
    return `http://127.0.0.1:${this.server?.port ?? 0}`;
  }

  async stop(): Promise<void> {
    await this.settled();
    await this.server?.stop(true);
  }

  /** Waits for every webhook delivery sent so far. */
  async settled(): Promise<void> {
    while (this.deliveries.size > 0) await Promise.all(this.deliveries);
  }

  /** A task as the engine keeps it, by id. */
  task(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  /** Revokes every API key of engine user `user`, as when a key is rotated in the engine. */
  revokeKeys(user: string): void {
    for (const [bearer, owner] of this.bearers) {
      if (owner === user && bearer.startsWith("kaneo_")) this.bearers.delete(bearer);
    }
  }

  /** Adds a task to `projectId` straight into the engine, assigned to engine user `user`, and answers its id. */
  seedTask(projectId: string, title: string, user: string | null): string {
    const project = this.projectOf(projectId);
    project.counter += 1;
    const at = this.now();
    const id = `t${randomUUID().replaceAll("-", "").slice(0, 20)}`;
    this.tasks.set(id, {
      id,
      projectId,
      position: project.counter,
      number: project.counter,
      userId: user,
      title,
      description: "",
      status: "to-do",
      priority: "low",
      startDate: null,
      dueDate: null,
      createdAt: at,
      updatedAt: at,
    });
    return id;
  }

  private now(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    this.calls.push(`${request.method} ${url.pathname}`);
    if (parts[0] !== "api") return refuse(404, "Not found");
    const path = parts.slice(1);
    const body = request.method === "GET" || request.method === "DELETE" ? {} : await readBody(request);
    const open = this.unauthenticated(request.method, path, body as Json);
    if (open !== null) return open;
    const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const me = this.bearers.get(bearer);
    if (me === undefined) return refuse(401, "Unauthorized");
    const named = `${request.method} ${url.pathname}`;
    const delay = this.delays.get(named);
    if (delay !== undefined) {
      this.waitingNow += 1;
      this.mostAtOnce = Math.max(this.mostAtOnce, this.waitingNow);
      try {
        await Bun.sleep(delay);
      } finally {
        this.waitingNow -= 1;
      }
    }
    const failure = this.failures.get(named);
    if (failure !== undefined) return refuse(failure, `${named} fails`);
    try {
      return this.route(request.method, path, url.searchParams, body as Json, me, bearer);
    } catch (error) {
      if (error instanceof Response) return error;
      throw error;
    }
  }

  /** Health, sign-in and sign-up, which need no bearer. */
  private unauthenticated(method: string, path: string[], body: Json): Response | null {
    const at = path.join("/");
    if (method === "GET" && at === "health") return Response.json({ status: "ok" });
    if (method === "POST" && at === "auth/sign-in/email") {
      const user = [...this.users.values()].find((one) => one.email === body.email);
      if (user === undefined || user.password === null || user.password !== body.password) {
        return refuse(401, "Invalid email or password");
      }
      return this.session(user.id);
    }
    if (method === "POST" && at === "auth/sign-up/email") {
      if (this.systemUser !== null) return refuse(400, "Password registration is currently disabled");
      const user = this.addUser(String(body.name), String(body.email), String(body.password));
      this.systemUser = user.id;
      return this.session(user.id);
    }
    return null;
  }

  private session(user: string): Response {
    const token = `session-${randomUUID()}`;
    this.bearers.set(token, user);
    return Response.json({ token: null, user: { id: user } }, { headers: { "set-auth-token": token } });
  }

  private addUser(name: string, email: string, password: string | null): User {
    const user = { id: `u${randomUUID().replaceAll("-", "").slice(0, 20)}`, name, email, password };
    this.users.set(user.id, user);
    return user;
  }

  /** Makes `user` (by email) a member of the one workspace, as a test that seeds the engine needs. */
  workspaceId(): string {
    const first = [...this.workspaces.values()][0];
    if (first === undefined) throw new Error("no workspace yet");
    return first.id;
  }

  private route(method: string, path: string[], query: URLSearchParams, body: Json, me: string, bearer: string) {
    const [head, second, third] = path;
    switch (`${method} ${head}`) {
      case "POST auth":
        return this.auth(path.slice(1).join("/"), body, me, bearer);
      case "GET workspace":
        return Response.json([...this.workspaces.values()].map(({ id, name, slug }) => ({ id, name, slug })));
      case "POST admin":
      case "GET admin":
      case "PATCH admin":
      case "PUT admin":
        return this.admin(method, path.slice(1), query, body);
      case "GET project":
        return second === undefined
          ? Response.json(
              [...this.projects.values()]
                .filter((one) => one.workspaceId === query.get("workspaceId"))
                .map(projectJson),
            )
          : Response.json(projectJson(this.projectOf(second)));
      case "POST project":
        return this.projectCreate(body);
      case "PUT project": {
        const project = this.projectOf(second ?? "");
        if (third === "archive") project.archivedAt = this.now();
        else if (third === "unarchive") project.archivedAt = null;
        else Object.assign(project, pick(body, ["name", "slug", "icon", "description", "isPublic"]));
        return Response.json(projectJson(project));
      }
      case "DELETE project": {
        const project = this.projectOf(second ?? "");
        this.projects.delete(project.id);
        for (const task of this.tasks.values()) if (task.projectId === project.id) this.tasks.delete(task.id);
        return Response.json(projectJson(project));
      }
      case "GET column":
        this.projectOf(second ?? "");
        return Response.json(
          COLUMNS.map((column, position) => ({ id: `c-${column.slug}`, ...column, position, icon: null })),
        );
      case "POST generic-webhook-integration":
        this.hooks.set(third ?? "", {
          webhookUrl: String(body.webhookUrl),
          secret: String(body.secret),
          events: body.events as Record<string, boolean>,
        });
        return Response.json({ id: randomUUID(), type: "generic-webhook" });
      case "GET label":
      case "GET external-link":
        return Response.json([]);
      case "GET activity":
        return Response.json(this.activity.filter((entry) => entry.taskId === second));
      case "GET comment":
        return Response.json(this.comments.filter((entry) => entry.taskId === second));
      case "POST comment":
        return this.comment(second ?? "", String(body.content ?? ""), me);
      case "GET search":
        return Response.json({ results: [] });
      case "POST task":
        return this.taskCreate(second ?? "", body, me);
      case "GET task":
        if (second === "tasks") return this.taskPage(third ?? "", query);
        if (second === "by-ticket-id") return this.byTicket(third ?? "");
        return Response.json(this.read(this.taskOf(second ?? "")));
      case "PUT task":
        return this.taskField(second ?? "", third ?? "", body, me);
      case "PATCH task": {
        const task = this.taskOf(second ?? "");
        if ("startDate" in body) task.startDate = (body.startDate as string | null) ?? null;
        task.updatedAt = this.now();
        return Response.json(task);
      }
      case "DELETE task": {
        const task = this.taskOf(second ?? "");
        this.tasks.delete(task.id);
        return Response.json(task);
      }
      default:
        return refuse(404, `no fake route for ${method} /${path.join("/")}`);
    }
  }

  private auth(at: string, body: Json, me: string, bearer: string): Response {
    switch (at) {
      case "organization/create": {
        const id = `w${randomUUID().replaceAll("-", "").slice(0, 20)}`;
        this.workspaces.set(id, { id, name: String(body.name), slug: String(body.slug), members: new Set([me]) });
        return Response.json({ id });
      }
      case "organization/update-role":
        return Response.json({ success: true });
      case "admin/impersonate-user": {
        const user = String(body.userId);
        if (!this.users.has(user)) return refuse(404, "User not found");
        return this.session(user);
      }
      case "api-key/create": {
        const key = `kaneo_${randomUUID().replaceAll("-", "")}`;
        this.bearers.set(key, me);
        return Response.json({ id: randomUUID(), key });
      }
      case "sign-out":
        this.bearers.delete(bearer);
        return Response.json({ success: true });
      default:
        return refuse(404, `no fake route for POST /auth/${at}`);
    }
  }

  private admin(method: string, path: string[], query: URLSearchParams, body: Json): Response {
    const [what, id, verb, member, role] = path;
    if (what === "users" && method === "POST" && id === undefined) {
      const email = String(body.email);
      if ([...this.users.values()].some((user) => user.email.toLowerCase() === email.toLowerCase())) {
        return refuse(409, "User already exists");
      }
      const user = this.addUser(String(body.name), email, null);
      return Response.json({ user: { id: user.id, name: user.name, email: user.email } });
    }
    if (what === "users" && method === "GET") {
      const search = (query.get("search") ?? "").toLowerCase();
      const users = [...this.users.values()].filter((user) => user.email.toLowerCase().includes(search));
      return Response.json({ users: users.map(({ id: userId, name, email }) => ({ id: userId, name, email })) });
    }
    if (what === "users" && id !== undefined) {
      const user = this.users.get(id);
      if (user === undefined) return refuse(404, "User not found");
      if (method === "PATCH") Object.assign(user, pick(body, ["name", "email"]));
      return Response.json({ success: true });
    }
    if (what === "workspaces" && verb === "members") {
      const workspace = this.workspaces.get(id ?? "");
      if (workspace === undefined) return refuse(404, "Workspace not found");
      if (method === "POST") {
        const user = String(body.userId);
        if (workspace.members.has(user)) return refuse(409, "Already a member");
        workspace.members.add(user);
      }
      void member;
      void role;
      return Response.json({ success: true });
    }
    return refuse(404, `no fake route for ${method} /admin/${path.join("/")}`);
  }

  private projectOf(id: string): Project {
    const project = this.projects.get(id);
    if (project === undefined) throw refuse(404, "Project not found");
    return project;
  }

  private taskOf(id: string): Task {
    const task = this.tasks.get(id);
    if (task === undefined) throw refuse(404, "Task not found");
    return task;
  }

  private projectCreate(body: Json): Response {
    const slug = String(body.slug);
    if ([...this.projects.values()].some((one) => one.slug === slug)) return refuse(409, "Slug taken");
    const project: Project = {
      id: `p${randomUUID().replaceAll("-", "").slice(0, 20)}`,
      name: String(body.name),
      slug,
      icon: String(body.icon ?? "Layout"),
      description: "",
      workspaceId: String(body.workspaceId),
      isPublic: false,
      archivedAt: null,
      createdAt: this.now(),
      counter: 0,
    };
    this.projects.set(project.id, project);
    return Response.json(projectJson(project));
  }

  /** Kaneo's `assertAssignableUser`: the assignee must be a member of the project's workspace. */
  private assignable(project: Project, user: string): void {
    if (!this.workspaces.get(project.workspaceId)?.members.has(user)) {
      throw refuse(404, "Assignee is not a member of the workspace");
    }
  }

  private taskCreate(projectId: string, body: Json, me: string): Response {
    const project = this.projectOf(projectId);
    const assignee = typeof body.userId === "string" && body.userId.trim() !== "" ? body.userId.trim() : null;
    if (assignee !== null) this.assignable(project, assignee);
    project.counter += 1;
    const at = this.now();
    const task: Task = {
      id: `t${randomUUID().replaceAll("-", "").slice(0, 20)}`,
      projectId,
      position: project.counter,
      number: project.counter,
      userId: assignee,
      title: String(body.title),
      description: String(body.description ?? ""),
      status: String(body.status ?? "to-do"),
      priority: String(body.priority ?? "low"),
      startDate: (body.startDate as string | undefined) ?? null,
      dueDate: (body.dueDate as string | undefined) ?? null,
      createdAt: at,
      updatedAt: at,
    };
    this.tasks.set(task.id, task);
    this.history(task.id, "create", me, null, {});
    this.emit(task, "task.created", me, {
      title: task.title,
      description: task.description,
      priority: task.priority,
      status: task.status,
      number: task.number,
    });
    // The bare row, as `create-task.ts` returns it: `userId` is the assignee, and there is no `assigneeId`.
    return Response.json({ ...task, assigneeName: assignee === null ? undefined : this.users.get(assignee)?.name });
  }

  private taskField(field: string, id: string, body: Json, me: string): Response {
    const task = this.taskOf(id);
    const project = this.projectOf(task.projectId);
    switch (field) {
      case "assignee": {
        const next = typeof body.userId === "string" && body.userId.trim() !== "" ? body.userId.trim() : null;
        if (next === task.userId) return Response.json(task);
        if (next !== null) this.assignable(project, next);
        const old = task.userId;
        task.userId = next;
        this.history(task.id, next === null ? "unassigned" : "assignee_changed", me, null, {
          oldAssignee: old,
          newAssignee: next,
        });
        if (next !== null) {
          this.emit(task, "task.assignee_changed", me, {
            title: task.title,
            oldAssigneeId: old,
            newAssigneeId: next,
            newAssignee: this.users.get(next)?.name ?? null,
          });
        }
        break;
      }
      case "status": {
        const old = task.status;
        task.status = String(body.status);
        if (old !== task.status) {
          this.emit(task, "task.status_changed", me, { title: task.title, oldStatus: old, newStatus: task.status });
        }
        break;
      }
      case "title":
        task.title = String(body.title);
        break;
      case "description":
        task.description = String(body.description);
        break;
      case "priority":
        task.priority = String(body.priority);
        break;
      case "due-date":
        task.dueDate = body.dueDate === "" ? null : String(body.dueDate);
        break;
      default:
        return refuse(404, `no fake route for PUT /task/${field}`);
    }
    task.updatedAt = this.now();
    return Response.json(task);
  }

  private comment(taskId: string, content: string, me: string): Response {
    const task = this.taskOf(taskId);
    const made = { id: randomUUID(), taskId, userId: me, content, createdAt: this.now(), updatedAt: this.now() };
    this.comments.push(made);
    const name = this.users.get(me)?.name ?? "";
    this.emit(task, "task.comment_created", me, { comment: `**${name}** commented:\n> ${content}` });
    return Response.json(made);
  }

  /** `getTask`: the row joined with its assignee user. */
  private read(task: Task): Json {
    const user = task.userId === null ? undefined : this.users.get(task.userId);
    return {
      id: task.id,
      isSubtask: false,
      title: task.title,
      number: task.number,
      description: task.description,
      status: task.status,
      columnId: `c-${task.status}`,
      priority: task.priority,
      startDate: task.startDate,
      dueDate: task.dueDate,
      recurrence: null,
      position: task.position,
      createdAt: task.createdAt,
      userId: task.userId,
      assigneeName: user?.name ?? null,
      assigneeId: user?.id ?? null,
      projectId: task.projectId,
    };
  }

  private byTicket(ticket: string): Response {
    const at = ticket.lastIndexOf("-");
    const slug = ticket.slice(0, at);
    const number = Number(ticket.slice(at + 1));
    const project = [...this.projects.values()].find((one) => one.slug.toUpperCase() === slug.toUpperCase());
    const task = [...this.tasks.values()].find((one) => one.projectId === project?.id && one.number === number);
    if (task === undefined) return refuse(404, "No accessible task has this ticket ID");
    return Response.json(this.read(task));
  }

  /** `getTasks`: one page in `position` order, grouped by column. */
  private taskPage(projectId: string, query: URLSearchParams): Response {
    const project = this.projectOf(projectId);
    const page = Math.max(Number(query.get("page") ?? 1), 1);
    const limit = Number(query.get("limit") ?? 50);
    const size = limit > 0 ? Math.min(limit, 100) : 50;
    const assignee = query.get("assigneeId");
    const status = query.get("status");
    const priority = query.get("priority");
    const all = [...this.tasks.values()]
      .filter((task) => task.projectId === projectId)
      .filter((task) => assignee === null || task.userId === assignee)
      .filter((task) => status === null || task.status === status)
      .filter((task) => priority === null || task.priority === priority)
      .toSorted((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1));
    const slice = all.slice((page - 1) * size, page * size);
    const columns = COLUMNS.map((column, position) => ({
      id: column.slug,
      columnId: `c-${column.slug}`,
      slug: column.slug,
      name: column.name,
      position,
      icon: null,
      isFinal: column.isFinal,
      tasks: slice
        .filter((task) => task.status === column.slug)
        .map((task) => ({
          ...this.read(task),
          descriptionDeferred: false,
          assigneeImage: null,
          subtaskCounts: { completed: 0, total: 0 },
          labels: [],
          externalLinks: [],
        })),
    }));
    return Response.json({
      data: { ...projectJson(project), columns, archivedTasks: [], plannedTasks: [] },
      pagination: {
        total: all.length,
        page,
        pageSize: size,
        totalPages: Math.max(1, Math.ceil(all.length / size)),
        relatedPage: 1,
        relatedPageSize: 100,
        relatedTotalPages: 1,
      },
    });
  }

  private history(taskId: string, type: string, user: string, content: string | null, data: Json): void {
    this.activity.push({ id: randomUUID(), taskId, type, userId: user, content, eventData: data, createdAt: this.now() });
  }

  /** Sends `event` to the project's webhook after the answer, as the engine's event bus does. */
  private emit(task: Task, event: string, actor: string, data: Json): void {
    const hook = this.hooks.get(task.projectId);
    const key = EVENT_KEYS[event];
    if (hook === undefined || key === undefined || hook.events[key] !== true) return;
    const project = this.projectOf(task.projectId);
    const user = this.users.get(actor);
    const column = COLUMNS.find((one) => one.slug === task.status);
    const payload = {
      event,
      timestamp: new Date(this.clock).toISOString(),
      integration: { type: "generic-webhook" },
      project: { id: project.id, name: project.name, workspaceId: project.workspaceId },
      task: {
        id: task.id,
        number: task.number,
        title: task.title,
        status: task.status,
        statusName: column?.name ?? task.status,
        priority: task.priority,
        url: `http://engine.example.com/task/${task.id}`,
      },
      actor: { id: user?.id ?? actor, name: user?.name ?? null },
      data,
    };
    const text = JSON.stringify(payload);
    const signature = createHmac("sha256", hook.secret).update(text).digest("hex");
    const delivery = Bun.sleep(5)
      .then(() =>
        fetch(hook.webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json", "x-kaneo-signature": signature },
          body: text,
        }),
      )
      .then(
        async (response) => {
          await response.arrayBuffer();
        },
        () => undefined,
      )
      .finally(() => this.deliveries.delete(delivery));
    this.deliveries.add(delivery);
  }
}

function projectJson(project: Project): Json {
  const { counter: _counter, ...rest } = project;
  return rest;
}

function pick(body: Json, keys: readonly string[]): Json {
  return Object.fromEntries(keys.filter((key) => key in body).map((key) => [key, body[key]]));
}

async function readBody(request: Request): Promise<unknown> {
  const text = await request.text();
  return text === "" ? {} : (JSON.parse(text) as unknown);
}
