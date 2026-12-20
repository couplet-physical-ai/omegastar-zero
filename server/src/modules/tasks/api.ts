/**
 * The `tasks.*` operations. Each runs as the caller, with their own engine key: the engine checks
 * their rights and records them as the actor. People in and out are OMZ person ids, text carries OMZ
 * mention markup, and every `{task}` takes a task id or a ref such as `LAU-2`.
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";

import {
  type Actor,
  type AppState,
  actorOf,
  audit,
  bool,
  DEFAULT_LIMIT,
  decodeCursor,
  encodeCursor,
  json,
  jsonBody,
  logger,
  MAX_LIMIT,
  OmzError,
  type OmzEnv,
  pathParam,
  pathTuple,
  queryParams,
  serde,
  settings,
  string,
  u32,
  usize,
} from "../../core/index.ts";
import { markup } from "../mentions/index.ts";
import { engines } from "../services/index.ts";
import { allInOrder, mapInOrder, started } from "../../lib/ordered/index.ts";
import { images } from "../../lib/runtime/index.ts";

import * as assignees from "./assignees.ts";
import * as bridge from "./bridge.ts";
import type { Bridge } from "./bridge.ts";
import { ENDPOINT_SETTING, EndpointSchema } from "./engine.ts";
import * as hooks from "./hooks.ts";
import { ID } from "./index.ts";
import { Call, Kaneo, whileConnected } from "./kaneo.ts";
import * as live from "./live.ts";
import * as model from "./model.ts";
import type {
  Activity,
  Comment,
  Directory,
  Hit,
  Label,
  Priority,
  Project,
  Status,
  Task,
} from "./model.ts";
import {
  PageQuerySchema,
  PrioritySchema,
  ProjectsQuerySchema,
  SearchQuerySchema,
  TasksQuerySchema,
  UuidSchema,
  pageQueryList,
  sortOrderEngine,
  taskSortEngine,
} from "./params.ts";
import type { TasksQuery } from "./params.ts";
import * as people from "./people.ts";
import type { Synced } from "./people.ts";

const log = logger("omz_tasks::api");

export const READ = "tasks:read";
export const WRITE = "tasks:write";
export const ADMIN = "tasks:admin";
/** The engine answers at most this many tasks a page. */
const ENGINE_PAGE = 100;
const SEARCH_LIMIT = 50;
const DEFAULT_ICON = "Layout";
const KEYS_MIN = 2;
const KEYS_MAX = 10;
/** The engine takes a big label off its tasks a batch at a time; past this many rounds the caller asks again. */
const LABEL_DELETE_ROUNDS = 200;

/** The JSON values the engine answers. */
type Json = unknown;

/**
 * `handler`, run `whileConnected` to its request: axum dropped a handler, and the engine calls it was waiting on,
 * when the client went away.
 */
function on(handler: (c: Context<OmzEnv>) => Promise<Response>): (c: Context<OmzEnv>) => Promise<Response> {
  return (c) => whileConnected(c.req.raw.signal, () => handler(c));
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/tasks/workspaces", on((c) => workspaces(state, c)));
  app.get("/api/v1/tasks/workspaces/:workspace/labels", on((c) => labelsList(state, c)));
  app.post("/api/v1/tasks/workspaces/:workspace/labels", on((c) => labelCreate(state, c)));
  app.patch("/api/v1/tasks/workspaces/:workspace/labels/:label", on((c) => labelUpdate(state, c)));
  app.delete("/api/v1/tasks/workspaces/:workspace/labels/:label", on((c) => labelDelete(state, c)));
  app.get("/api/v1/tasks/projects", on((c) => projectsList(state, c)));
  app.post("/api/v1/tasks/projects", on((c) => projectCreate(state, c)));
  app.get("/api/v1/tasks/projects/:project", on((c) => projectGet(state, c)));
  app.patch("/api/v1/tasks/projects/:project", on((c) => projectUpdate(state, c)));
  app.delete("/api/v1/tasks/projects/:project", on((c) => projectDelete(state, c)));
  app.get("/api/v1/tasks/projects/:project/columns", on((c) => statusesList(state, c)));
  app.get("/api/v1/tasks/projects/:project/tasks", on((c) => list(state, c)));
  app.post("/api/v1/tasks/projects/:project/tasks", on((c) => create(state, c)));
  app.get("/api/v1/tasks/items/:task", on((c) => getTask(state, c)));
  app.patch("/api/v1/tasks/items/:task", on((c) => update(state, c)));
  app.delete("/api/v1/tasks/items/:task", on((c) => deleteTask(state, c)));
  app.get("/api/v1/tasks/items/:task/comments", on((c) => commentsList(state, c)));
  app.post("/api/v1/tasks/items/:task/comments", on((c) => commentCreate(state, c)));
  app.get("/api/v1/tasks/items/:task/activity", on((c) => activityList(state, c)));
  app.put("/api/v1/tasks/items/:task/labels/:label", on((c) => labelAttach(state, c)));
  app.delete("/api/v1/tasks/items/:task/labels/:label", on((c) => labelDetach(state, c)));
  app.put("/api/v1/tasks/items/:task/assignees/:person", on((c) => assigneeAdd(state, c)));
  app.delete("/api/v1/tasks/items/:task/assignees/:person", on((c) => assigneeRemove(state, c)));
  app.post("/api/v1/tasks/items/:task/links", on((c) => linkAdd(state, c)));
  app.delete("/api/v1/tasks/items/:task/links/:link", on((c) => linkRemove(state, c)));
  app.patch("/api/v1/tasks/comments/:comment", on((c) => commentUpdate(state, c)));
  app.delete("/api/v1/tasks/comments/:comment", on((c) => commentDelete(state, c)));
  app.get("/api/v1/tasks/mine", on((c) => mine(state, c)));
  app.get("/api/v1/tasks/search", on((c) => search(state, c)));
  app.get("/api/v1/tasks/admin/status", on((c) => adminStatus(state, c)));
  app.post("/api/v1/tasks/admin/sync", on((c) => adminSync(state, c)));
  app.post(hooks.PATH, on((c) => hooks.receive(state, c)));
  app.get(live.PATH, on((c) => live.events(actorOf(c), c.req.raw.signal)));
  return app;
}

function bad(code: string, message: string): OmzError {
  return OmzError.badRequest(code, message);
}

/** The parts of an actor the rights checks use. */
interface Rights {
  can(permission: string): boolean;
  require(permission: string): void;
}

/** `tasks:read`, which `tasks:write` and `tasks:admin` include. */
export function mayRead(actor: Rights): void {
  if (actor.can(WRITE) || actor.can(ADMIN)) {
    return;
  }
  actor.require(READ);
}

/** `tasks:write`, which `tasks:admin` includes. */
export function mayWrite(actor: Rights): void {
  if (actor.can(ADMIN)) {
    return;
  }
  actor.require(WRITE);
}

export function sameWorkspace(have: string, wanted: string | null | undefined): void {
  if (wanted != null && wanted !== have) {
    throw OmzError.notFound("workspace");
  }
}

/** What an operation needs of its caller. */
type Need = "Read" | "Write";

async function caller(state: AppState, actor: Actor, need: Need): Promise<Caller> {
  if (need === "Read") {
    mayRead(actor);
  } else {
    mayWrite(actor);
  }
  const person = actor.person();
  if (person == null) {
    throw OmzError.unauthorized();
  }
  const connected = await bridge.connect(state);
  const role = actor.can(ADMIN) ? people.Role.Admin : people.Role.Member;
  // One read gives both the engine user and the admin flag of someone who already has an account.
  const account = await people.activeAccount(state.db().sql, person);
  if (account === null) {
    const user = await people.ensure(state, connected, person);
    await people.alignRole(state, connected, person, user, role);
  } else {
    await people.alignRole(state, connected, person, account.user_id, role, account);
  }
  return new Caller(connected, person);
}

/** A caller with an engine account, and the engine. */
class Caller {
  readonly bridge: Bridge;

  constructor(
    connected: Bridge,
    readonly person: string,
  ) {
    this.bridge = connected;
  }

  run(state: AppState, call: Call): Promise<Json> {
    if (call.method === "GET" || call.path[0] !== "project") {
      return this.bridge.asPerson(state, this.person, call);
    }
    // A project write, done or not, may change the project list, so every kept list goes.
    return this.bridge.asPerson(state, this.person, call).finally(() => bridge.forgetProjects(state));
  }

  workspace(): string {
    return this.bridge.workspace;
  }

  /** Checks that `wanted` is the workspace every project lives in. */
  inWorkspace(wanted: string | null | undefined): void {
    sameWorkspace(this.workspace(), wanted);
  }

  /** One page of a project's tasks across its columns, and how many pages there are. */
  async enginePage(state: AppState, call: Call): Promise<[Json[], number]> {
    const answer = await this.run(state, call);
    const columns = model.items(get(get(answer, "data"), "columns") ?? null);
    const tasks = columns.flatMap((column) => [...model.items(get(column, "tasks") ?? null)]);
    const pages = model.asU64(get(get(answer, "pagination"), "totalPages")) ?? 0;
    return [tasks, pages];
  }

  /** Tells open Tasks screens that `kind` happened to the comment `raw` of the engine. */
  tellComment(kind: string, raw: Json): void {
    live.publish({
      kind,
      project_id: null,
      task_id: model.maybeText(raw, "taskId"),
      ref: null,
      actor_id: this.person,
    });
  }

  /** Tells live clients the workspace's labels changed. */
  tellLabels(kind: string): void {
    live.publish({ kind, project_id: null, task_id: null, ref: null, actor_id: this.person });
  }

  /** Deletes label `id` the way the engine does it: repeated while it answers `pendingDeletion`. */
  async dropLabel(state: AppState, id: string): Promise<void> {
    for (let round = 0; round < LABEL_DELETE_ROUNDS; round += 1) {
      const answer = await this.run(state, Call.delete(["label", id]).what("label"));
      if (!pendingDeletion(answer)) {
        return;
      }
    }
    throw OmzError.conflict(
      "tasks_label_deleting",
      "the label is still being taken off its tasks; delete it again",
    );
  }

  tell(kind: string, projectId: string, task: Task | null): void {
    live.publish({
      kind,
      project_id: projectId,
      task_id: task === null ? null : task.id,
      ref: task === null ? null : task.ref,
      actor_id: this.person,
    });
  }

  async projects(state: AppState): Promise<Json[]> {
    const found = await this.run(
      state,
      Call.get(["project"])
        .query("workspaceId", this.workspace())
        .query("includeArchived", "true")
        .what("project"),
    );
    return [...model.items(found)];
  }

  /** The workspace's projects as the caller read them less than 10 s ago, or read now. */
  private async knownProjects(state: AppState): Promise<Json[]> {
    const at = performance.now();
    const kept = bridge.keptProjects(state, this.workspace(), this.person, at);
    if (kept !== null) return kept;
    const since = bridge.projectChanges(state);
    const read = await this.projects(state);
    bridge.keepProjects(state, this.workspace(), this.person, read, since, at);
    return read;
  }

  /** The project with id or key `wanted`. */
  async project(state: AppState, wanted: string): Promise<Json> {
    const found = (await this.knownProjects(state)).find(
      (project) =>
        model.text(project, "id") === wanted || asciiEqualIgnoreCase(model.text(project, "slug"), wanted),
    );
    if (found === undefined) {
      throw OmzError.notFound("project");
    }
    return found;
  }

  /** The engine's task with id or ref `wanted`. */
  task(state: AppState, wanted: string): Promise<Json> {
    const call = model.isTaskRef(wanted)
      ? Call.get(["task", "by-ticket-id", asciiUpper(wanted)]).query("workspaceId", this.workspace())
      : Call.get(["task", wanted]);
    return this.run(state, call.what("task"));
  }

  /** The workspace's labels as the engine keeps them: the ones people pick from and their per-task copies. */
  async engineLabels(state: AppState): Promise<Json[]> {
    const all = await this.run(state, Call.get(["label", "workspace", this.workspace()]).what("label"));
    return [...model.items(all)];
  }

  /** The labels people pick from, without the per-task copies the engine keeps. */
  async labels(state: AppState): Promise<Label[]> {
    return model.workspaceLabels(await this.engineLabels(state));
  }

  /**
   * The whole task: its project key, labels and links.
   * Every read starts at once, and each is awaited where the serial code awaited it, so the first error stays the same.
   */
  async full(state: AppState, raw: Json): Promise<Task> {
    const id = model.text(raw, "id");
    const projectCall = started(
      this.run(state, Call.get(["project", model.text(raw, "projectId")]).what("project")),
    );
    const labelsCall = started(this.run(state, Call.get(["label", "task", id]).what("task")));
    const linksCall = started(this.run(state, Call.get(["external-link", "task", id]).what("task")));
    const historyCall = started(this.run(state, Call.get(["activity", id]).what("task")));
    const directoryCall = started(people.directory(state));
    const knownCall = started(this.labels(state));
    const storedCall = started(assignees.stored(state.db().sql, id));
    const project = await projectCall;
    const labels = await labelsCall;
    const links = await linksCall;
    const history = await historyCall;
    let whole = raw;
    if (isObject(raw)) {
      whole = { ...raw, labels, externalLinks: links };
    }
    const directory = await directoryCall;
    const task = model.task(whole, model.text(project, "slug"), directory);
    task.creator_id = model.creator(history, directory);
    relabel(task.labels, await knownCall);
    return assignees.withAssignees(task, await storedCall);
  }

  /** Everyone engine task `raw` is assigned to, in order. */
  async assignedTo(state: AppState, raw: Json): Promise<string[]> {
    const directory = await people.directory(state);
    const stored = await assignees.stored(state.db().sql, model.text(raw, "id"));
    return assignees.assigneesOf(directory.personAt(raw, "assigneeId"), stored);
  }

  /** `text` for the engine: each mentioned person gets an engine account first. */
  async engineText(state: AppState, omz: string): Promise<string> {
    for (const person of markup.people(omz)) {
      try {
        await people.ensure(state, this.bridge, person);
      } catch (error) {
        log.debug("a mentioned person has no engine account", { error: String(error), person });
      }
    }
    return (await people.directory(state)).toEngine(omz);
  }

  /** The engine user of `person`, made now when needed. */
  user(state: AppState, person: string): Promise<string> {
    return people.ensure(state, this.bridge, person);
  }

  /** The engine user for `person`, sent as `assignee_id`; an inactive person fails on that field. */
  async assignee(state: AppState, person: string, field = "assignee_id"): Promise<string> {
    try {
      return await this.user(state, person);
    } catch (error) {
      if (people.isInactive(error)) {
        throw OmzError.field("tasks_person_inactive", field, "Choose an active person");
      }
      throw error;
    }
  }

  /** The engine users of `chosen`, in order, each made when needed; an inactive person fails on `field`. */
  async assignees(state: AppState, chosen: readonly string[], field: string): Promise<string[]> {
    const users: string[] = [];
    for (const person of chosen) {
      users.push(await this.assignee(state, person, field));
    }
    return users;
  }
}

/** The engine answers a label deletion it has not finished with `pendingDeletion: true`. */
export function pendingDeletion(answer: Json): boolean {
  return get(answer, "pendingDeletion") === true;
}

/** Gives the engine's per-task label copies the ids of the labels people pick from, by name. */
export function relabel(labels: Label[], known: readonly Label[]): void {
  for (const label of labels) {
    const found = known.find((candidate) => candidate.name === label.name);
    if (found !== undefined) {
      label.id = found.id;
    }
  }
}

/** `?limit=&cursor=` of a list, as `ListQuery` holds it. */
export interface Listing {
  limit?: number | null;
  cursor?: string | null;
}

/** A page of `all` at the offset `query.cursor` holds, of `limit` items when the query names none. */
export function sliceOr<T>(all: readonly T[], query: Listing, limit: number): [T[], string | null] {
  return slice(all, { limit: query.limit ?? limit, cursor: query.cursor ?? null });
}

/** A page of `all` at the offset `query.cursor` holds. */
export function slice<T>(all: readonly T[], query: Listing): [T[], string | null] {
  const start = query.cursor == null ? 0 : decodeCursor(query.cursor, usize());
  const limit = query.limit == null ? DEFAULT_LIMIT : Math.min(Math.max(query.limit, 1), MAX_LIMIT);
  const page = all.slice(start, start + limit);
  const end = start + page.length;
  const next = end < all.length ? encodeCursor(end) : null;
  return [page, next];
}

/**
 * A field of a patch: left out (`undefined`), `null`, or a value.
 * The Rust `Field<T>` enum: `Absent`, `Null`, `Value(T)`.
 */
export type Field<T> = T | null | undefined;

export function fieldIsAbsent<T>(field: Field<T>): boolean {
  return field === undefined;
}

function day(field: string, value: string): string {
  const stamp = model.timestamp(value);
  if (stamp == null) {
    throw OmzError.field("invalid_date", field, "Use a date such as 2027-01-31");
  }
  return stamp;
}

export function titleOf(title: string): string {
  const trimmed = title.trim();
  if (trimmed === "") {
    throw OmzError.field("invalid_title", "title", "A title is required");
  }
  return trimmed;
}

/** `{"items": [...], "next_cursor": ...}` */
export interface PageOf<T> {
  items: T[];
  next_cursor: string | null;
}

function pageOf<T>([items, next]: [T[], string | null]): PageOf<T> {
  return { items, next_cursor: next };
}

export type WorkspacePage = PageOf<Workspace>;
export type ProjectPage = PageOf<Project>;
export type StatusPage = PageOf<Status>;
export type TaskPage = PageOf<Task>;
export type CommentPage = PageOf<Comment>;
export type ActivityPage = PageOf<Activity>;
export type LabelPage = PageOf<Label>;
export type HitPage = PageOf<Hit>;

/** The space every project lives in. There is one. */
export interface Workspace {
  id: string;
  name: string;
}

async function workspaces(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const found = await caller(state, actor, "Read");
  const workspace: Workspace = { id: found.workspace(), name: bridge.WORKSPACE_NAME };
  return json(c, pageOf<Workspace>([[workspace], null]));
}

async function projectsList(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const query = queryParams(c, ProjectsQuerySchema);
  const found = await caller(state, actor, "Read");
  found.inWorkspace(query.workspace);
  const archived = query.archived;
  const all: Project[] = (await found.projects(state))
    .map((raw) => model.project(raw))
    .filter((project) => archived == null || project.archived === archived);
  return json(c, pageOf(slice(all, { limit: query.limit ?? null, cursor: query.cursor ?? null })));
}

const optionalString = string().nullish();

/** The doc comment of a text field with mentions in it. */
const MENTION_TEXT = "Text with mentions written `@[Name](person:<uuid>)`.";

/** The doc comment of a label colour. */
const COLOR = "A `#rrggbb` colour.";

/** A serde `Uuid`: hyphenated, simple, braced or URN, answered lower-case and hyphenated. */
const uuid = UuidSchema;

/** A `#[serde(deny_unknown_fields)]` struct named `name`. */
function strictStruct<T extends z.ZodRawShape>(name: string, shape: T) {
  return serde(z.strictObject(shape), { name });
}

export interface NewProject {
  /** From `tasks.workspaces`; the one workspace when left out. */
  workspace_id?: string | null;
  name: string;
  /** 2 to 10 letters and digits, starting with a letter, that prefix task refs. Unique. */
  key: string;
  /** An icon name, `Layout` when left out. */
  icon?: string | null;
  description?: string | null;
}

export const NewProjectSchema = strictStruct("NewProject", {
  workspace_id: optionalString.describe("From `tasks.workspaces`; the one workspace when left out."),
  name: string(),
  key: string().describe("2 to 10 letters and digits, starting with a letter, that prefix task refs. Unique."),
  icon: optionalString.describe("An icon name, `Layout` when left out."),
  description: optionalString,
});

export function keyOf(key: string): string {
  const upper = asciiUpper(key.trim());
  const valid =
    upper.length >= KEYS_MIN && upper.length <= KEYS_MAX && /^[A-Za-z][A-Za-z0-9]*$/.test(upper);
  if (!valid) {
    throw OmzError.field("invalid_key", "key", "Use 2 to 10 letters and digits, starting with a letter");
  }
  return upper;
}

/** A 409 from the engine on a project write is a key another project has. */
export function keyTaken(key: string): (error: unknown) => unknown {
  return (error) => {
    if (error instanceof OmzError && error.kind === "conflict") {
      return OmzError.conflict("project_key_taken", `another project has the key ${key}`);
    }
    return error;
  };
}

export function nameOf(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "") {
    throw OmzError.field("invalid_name", "name", "A name is required");
  }
  return trimmed;
}

async function projectCreate(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const input: NewProject = await jsonBody(c, NewProjectSchema);
  const name = nameOf(input.name);
  const key = keyOf(input.key);
  const found = await caller(state, actor, "Write");
  found.inWorkspace(input.workspace_id);
  const icon = input.icon ?? DEFAULT_ICON;
  let made = await found
    .run(
      state,
      Call.post(["project"], { icon, name, slug: key, workspaceId: found.workspace() }).what("project"),
    )
    .catch((error: unknown) => {
      throw keyTaken(key)(error);
    });
  const id = model.text(made, "id");
  if (input.description != null) {
    made = await found.run(
      state,
      Call.put(["project", id], {
        description: input.description,
        icon,
        isPublic: false,
        name,
        slug: key,
      }).what("project"),
    );
  }
  await hooks.register(state, found.bridge, id, await hooks.url(state));
  found.tell("project.created", id, null);
  return json(c, model.project(made), 201);
}

async function projectGet(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const project = pathParam(c, "project");
  const found = await caller(state, actor, "Read");
  return json(c, model.project(await found.project(state, project)));
}

export interface ProjectPatch {
  name?: string | null;
  /** A new key renames the refs of every task in the project. */
  key?: string | null;
  icon?: string | null;
  description?: string | null;
  /** Archive or restore the project. */
  archived?: boolean | null;
}

export const ProjectPatchSchema = strictStruct("ProjectPatch", {
  name: optionalString,
  key: optionalString.describe("A new key renames the refs of every task in the project."),
  icon: optionalString,
  description: optionalString,
  archived: bool().nullish().describe("Archive or restore the project."),
});

async function projectUpdate(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const project = pathParam(c, "project");
  const input: ProjectPatch = await jsonBody(c, ProjectPatchSchema);
  const name = input.name == null ? null : nameOf(input.name);
  const key = input.key == null ? null : keyOf(input.key);
  const found = await caller(state, actor, "Write");
  const current = await found.project(state, project);
  const id = model.text(current, "id");
  const edited = name !== null || key !== null || input.icon != null || input.description != null;
  if (edited) {
    const isPublic = get(current, "isPublic");
    const body = {
      description: input.description ?? model.text(current, "description"),
      icon: input.icon ?? model.text(current, "icon"),
      isPublic: typeof isPublic === "boolean" ? isPublic : false,
      name: name ?? model.text(current, "name"),
      slug: key ?? model.text(current, "slug"),
    };
    const slug = model.text(body, "slug");
    await found.run(state, Call.put(["project", id], body).what("project")).catch((error: unknown) => {
      throw keyTaken(slug)(error);
    });
  }
  if (input.archived != null) {
    const verb = input.archived ? "archive" : "unarchive";
    await found.run(state, Call.put(["project", id, verb], {}).what("project"));
  }
  found.tell("project.updated", id, null);
  return json(c, model.project(await found.project(state, id)));
}

async function projectDelete(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const project = pathParam(c, "project");
  actor.require(ADMIN);
  const found = await caller(state, actor, "Write");
  const id = model.text(await found.project(state, project), "id");
  await found.run(state, Call.delete(["project", id]).what("project"));
  await state.db().sql.unsafe("DELETE FROM omz.tasks_hooks WHERE project_id = $1", [id]);
  await assignees.forgetProject(state.db().sql, id);
  found.tell("project.deleted", id, null);
  return c.body(null, 204);
}

async function statusesList(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const project = pathParam(c, "project");
  const found = await caller(state, actor, "Read");
  const id = model.text(await found.project(state, project), "id");
  return json(c, pageOf([await statuses(state, found, id), null]));
}

async function statuses(state: AppState, found: Caller, project: string): Promise<Status[]> {
  const columns = await found.run(state, Call.get(["column", project]).what("project"));
  const all: Status[] = model.items(columns).map((raw) => model.status(raw));
  // Positions are `i64`s, a `bigint` past 2^53: compare, never subtract.
  return all.toSorted((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
}

async function list(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const project = pathParam(c, "project");
  const query: TasksQuery = queryParams(c, TasksQuerySchema);
  const found = await caller(state, actor, "Read");
  // The directory does not need the project, so both reads start at once; each is awaited where it was before.
  const projectCall = started(found.project(state, project));
  const directoryCall = started(people.directory(state));
  const projectFound = await projectCall;
  const page = query.cursor == null ? 1 : decodeCursor(query.cursor, u32());
  const directory = await directoryCall;
  const projectId = model.text(projectFound, "id");
  const pool = state.db().sql;
  // The engine filters by a task's first assignee. Someone on tasks of the project after the first place
  // is matched here instead, on the same pages of the project read without that filter.
  const anyOf =
    query.assignee_id != null && (await assignees.laterIn(pool, projectId, query.assignee_id))
      ? query.assignee_id
      : null;
  const call = tasksCall(projectId, anyOf === null ? query : { ...query, assignee_id: null }, page, directory);
  if (call === null) {
    return json(c, pageOf<Task>([[], null]));
  }
  const [[raws, pages], labels] = await allInOrder([found.enginePage(state, call), found.labels(state)]);
  const key = model.text(projectFound, "slug");
  const all = await assignees.fill(
    pool,
    raws.map((raw) => labelled(raw, key, directory, labels)),
  );
  const tasks = anyOf === null ? all : all.filter((task) => task.assignee_ids.includes(anyOf));
  const next = page < pages ? encodeCursor(Math.min(page + 1, U32_MAX)) : null;
  return json(c, pageOf([tasks, next]));
}

/** A task of a list, its labels with the ids people pick from. */
function labelled(raw: Json, key: string, directory: Directory, labels: readonly Label[]): Task {
  const task = model.task(raw, key, directory);
  relabel(task.labels, labels);
  return task;
}

/**
 * The engine query for page `page` of a project's tasks; none when the asked-for assignee has no
 * engine account, and so no tasks.
 */
export function tasksCall(project: string, query: TasksQuery, page: number, directory: Directory): Call | null {
  const limit = query.limit == null ? DEFAULT_LIMIT : Math.min(Math.max(query.limit, 1), ENGINE_PAGE);
  let call = Call.get(["task", "tasks", project])
    .query("page", String(page))
    .query("limit", String(limit))
    .what("project");
  if (query.status != null) {
    call = call.query("status", query.status);
  }
  if (query.priority != null) {
    call = call.query("priority", query.priority);
  }
  if (query.assignee_id != null) {
    const user = directory.user(query.assignee_id);
    if (user == null) {
      return null;
    }
    call = call.query("assigneeId", user);
  }
  if (query.due_before != null) {
    call = call.query("dueBefore", day("due_before", query.due_before));
  }
  if (query.due_after != null) {
    call = call.query("dueAfter", day("due_after", query.due_after));
  }
  if (query.sort != null) {
    call = call.query("sortBy", taskSortEngine(query.sort));
  }
  if (query.order != null) {
    call = call.query("sortOrder", sortOrderEngine(query.order));
  }
  return call;
}

export interface NewTask {
  title: string;
  /** Text with mentions written `@[Name](person:<uuid>)`. */
  description?: string | null;
  /** A status id of the project; its first status when left out. */
  status?: string | null;
  priority?: Priority | null;
  assignee_id?: string | null;
  /** Everyone to assign, in order; see `ASSIGNEE_IDS`. */
  assignee_ids?: string[] | null;
  /** `YYYY-MM-DD`. */
  due_date?: string | null;
  /** `YYYY-MM-DD`. */
  start_date?: string | null;
  /** Label ids from `tasks.labels`. */
  label_ids?: string[] | null;
}

/** The doc comment of `assignee_ids` in a write. */
const ASSIGNEE_IDS =
  "Everyone the task is assigned to, in order, at most 20; `[]` assigns nobody. `assignee_id` is the first of them. " +
  "Sent alone, `assignee_id` assigns only that person, and `null` nobody. Sent with `assignee_ids`, it must be its first " +
  "(`null` for `[]`). Each newly assigned person is notified.";

export const NewTaskSchema = strictStruct("NewTask", {
  title: string(),
  description: optionalString.describe(MENTION_TEXT),
  status: optionalString.describe("A status id of the project; its first status when left out."),
  priority: PrioritySchema.nullish(),
  assignee_id: uuid.nullish(),
  assignee_ids: z.array(uuid).nullish().describe(ASSIGNEE_IDS),
  due_date: optionalString.describe("`YYYY-MM-DD`."),
  start_date: optionalString.describe("`YYYY-MM-DD`."),
  label_ids: z.array(string()).nullish().describe("Label ids from `tasks.labels`."),
});

async function create(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const project = pathParam(c, "project");
  const input: NewTask = await jsonBody(c, NewTaskSchema);
  const title = titleOf(input.title);
  const due = input.due_date == null ? null : day("due_date", input.due_date);
  const start = input.start_date == null ? null : day("start_date", input.start_date);
  const chosen = assignees.wanted(input) ?? [];
  const found = await caller(state, actor, "Write");
  const id = model.text(await found.project(state, project), "id");
  let status: string;
  if (input.status != null) {
    status = input.status;
  } else {
    const first = (await statuses(state, found, id))[0];
    status = first === undefined ? "to-do" : first.id;
  }
  const description = await found.engineText(state, input.description ?? "");
  const body: Record<string, Json> = {};
  body.title = title;
  body.description = description;
  body.priority = input.priority ?? "no-priority";
  body.status = status;
  const users = await found.assignees(state, chosen, assignees.fieldOf(input));
  if (users[0] !== undefined) {
    body.userId = users[0];
  }
  if (due !== null) {
    body.dueDate = due;
  }
  if (start !== null) {
    body.startDate = start;
  }
  const made = await found.run(state, Call.post(["task", id], sortedObject(body)).what("project"));
  const madeId = model.text(made, "id");
  if (chosen.length > 0) {
    await assignees.write(state.db().sql, madeId, id, chosen);
  }
  if (input.label_ids != null) {
    await setLabels(state, found, madeId, input.label_ids);
  }
  const task = await found.full(state, made);
  // The engine tells its assignee, the first, and the people the description mentions; the server tells the others.
  const mentioned = markup.people(task.description);
  const others = chosen.slice(1).filter((person) => !mentioned.includes(person));
  await hooks.assignedAnew(state, found.person, task, others, "task.created");
  found.tell("task.created", task.project_id, task);
  return json(c, task, 201);
}

async function getTask(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const wanted = pathParam(c, "task");
  const found = await caller(state, actor, "Read");
  const raw = await found.task(state, wanted);
  return json(c, await found.full(state, raw));
}

export interface TaskPatch {
  title?: string | null;
  /** Text with mentions written `@[Name](person:<uuid>)`. */
  description?: string | null;
  /** A status id of the project. */
  status?: string | null;
  priority?: Priority | null;
  /** `null` unassigns the task. */
  assignee_id?: Field<string>;
  /** Everyone the task is assigned to, in order; left out or `null` keeps them. See `ASSIGNEE_IDS`. */
  assignee_ids?: string[] | null;
  /** `YYYY-MM-DD`; `null` clears it. */
  due_date?: Field<string>;
  /** `YYYY-MM-DD`; `null` clears it. */
  start_date?: Field<string>;
  /** Label ids from `tasks.labels`: the task's whole set of labels. */
  label_ids?: string[] | null;
}

/** Keys left out stay out (`Absent`), `null` stays `null`. */
export const TaskPatchSchema = strictStruct("TaskPatch", {
  title: optionalString,
  description: optionalString.describe(MENTION_TEXT),
  status: optionalString.describe("A status id of the project."),
  priority: PrioritySchema.nullish(),
  // `#[serde(default)] Field<T>`: `Option<T>` read in, left out is `Absent`.
  assignee_id: serde(uuid.nullish(), { doubleOption: true }).describe("`null` unassigns the task."),
  assignee_ids: z
    .array(uuid)
    .nullish()
    .describe(`${ASSIGNEE_IDS} Left out or \`null\`, the assignees stay as they are.`),
  due_date: serde(string().nullish(), { doubleOption: true }).describe("`YYYY-MM-DD`; `null` clears it."),
  start_date: serde(string().nullish(), { doubleOption: true }).describe("`YYYY-MM-DD`; `null` clears it."),
  label_ids: z
    .array(string())
    .nullish()
    .describe("Label ids from `tasks.labels`: the task's whole set of labels."),
});

/** The engine calls a patch makes, one per field, in a fixed order. */
export function changes(
  id: string,
  patch: TaskPatch,
  description: string | null,
  assignee: string | null,
): Call[] {
  const calls: Call[] = [];
  const field = (name: string, body: Json): Call => Call.put(["task", name, id], body).what("task");
  if (patch.title != null) {
    calls.push(field("title", { title: titleOf(patch.title) }));
  }
  if (description !== null) {
    calls.push(field("description", { description }));
  }
  if (patch.status != null) {
    calls.push(field("status", { status: patch.status }));
  }
  if (patch.priority != null) {
    calls.push(field("priority", { priority: patch.priority }));
  }
  if (!fieldIsAbsent(patch.assignee_id)) {
    calls.push(field("assignee", { userId: assignee ?? "" }));
  }
  if (patch.due_date === null) {
    calls.push(field("due-date", { dueDate: "" }));
  } else if (patch.due_date !== undefined) {
    calls.push(field("due-date", { dueDate: day("due_date", patch.due_date) }));
  }
  if (patch.start_date === null) {
    calls.push(Call.patch(["task", id], { startDate: null }).what("task"));
  } else if (patch.start_date !== undefined) {
    calls.push(Call.patch(["task", id], { startDate: day("start_date", patch.start_date) }).what("task"));
  }
  return calls;
}

async function update(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const wanted = pathParam(c, "task");
  const input: TaskPatch = await jsonBody(c, TaskPatchSchema);
  changes("check", input, null, null);
  const chosen = assignees.wanted(input);
  const found = await caller(state, actor, "Write");
  const before = await found.task(state, wanted);
  const id = model.text(before, "id");
  const was = chosen === undefined ? [] : await found.assignedTo(state, before);
  await apply(state, found, before, input, chosen === undefined ? undefined : { chosen, was });
  const raw = await found.run(state, Call.get(["task", id]).what("task"));
  const task = await found.full(state, raw);
  if (chosen !== undefined) {
    await assigned(state, actor, found, task, was);
  }
  if (input.description != null) {
    const directory = await people.directory(state);
    const old = directory.toOmz(model.text(before, "description"));
    await hooks.mentionedAnew(state, found.person, task, old);
  }
  found.tell("task.updated", task.project_id, task);
  return json(c, task);
}

/**
 * Makes the engine calls `input` asks for on engine task `raw`. `assigning.chosen`, the assignees the write asks for, is kept
 * just before the engine takes its first person, and put back when the engine refuses.
 */
async function apply(
  state: AppState,
  found: Caller,
  raw: Json,
  input: TaskPatch,
  assigning: { chosen: string[]; was: string[] } | undefined,
): Promise<void> {
  const id = model.text(raw, "id");
  const description = input.description == null ? null : await found.engineText(state, input.description);
  const chosen = assigning?.chosen;
  // The first person, as before, and everyone newly assigned need an engine account and to be active. People
  // who stay on the task after the first place keep their place even when they left.
  const checked =
    chosen === undefined ? [] : [...new Set([...chosen.slice(0, 1), ...assignees.added(assigning?.was ?? [], chosen)])];
  const users = await found.assignees(state, checked, assignees.fieldOf(input));
  const engine: TaskPatch = chosen === undefined ? input : { ...input, assignee_id: chosen[0] ?? null };
  for (const call of changes(id, engine, description, chosen?.length ? (users[0] ?? null) : null)) {
    if (chosen !== undefined && call.path[1] === "assignee") {
      await keepAssignees(state, raw, chosen, () => found.run(state, call));
    } else {
      await found.run(state, call);
    }
  }
  if (input.label_ids != null) {
    await setLabels(state, found, id, input.label_ids);
  }
}

/**
 * Keeps `chosen` as the assignees of engine task `raw`, then runs `engine`, the call that gives the engine the first
 * of them. The engine's `task.assignee_changed` event then finds that person kept (see `hooks.About.of`).
 * The list kept before comes back when the call fails.
 */
async function keepAssignees(state: AppState, raw: Json, chosen: readonly string[], engine: () => Promise<unknown>) {
  const pool = state.db().sql;
  const id = model.text(raw, "id");
  const project = model.text(raw, "projectId");
  const kept = await assignees.stored(pool, id);
  await assignees.write(pool, id, project, chosen);
  try {
    await engine();
  } catch (error) {
    await assignees.write(pool, id, project, kept);
    throw error;
  }
}

/** After a change of `task`'s assignees from `was`: tells the newly assigned and records the change. */
async function assigned(state: AppState, actor: Actor, found: Caller, task: Task, was: readonly string[]) {
  const now = task.assignee_ids;
  await hooks.assignedAnew(state, found.person, task, assignees.added(was, now), "task.assignee_changed");
  if (now.length !== was.length || now.some((person, at) => person !== was[at])) {
    const data = { assignee_ids: now, was };
    await audit.record(state.db().sql, actor, "tasks.assignees.update", `tasks/items/${task.id}`, data);
  }
}

/**
 * Gives engine task `raw`, assigned to `was`, the assignees `chosen`. The engine keeps the first: it is called only
 * when the first changes. Someone already on the task keeps their engine account even when they left, so taking
 * the first off always works; a new person needs one and to be active.
 */
async function reassign(state: AppState, found: Caller, raw: Json, was: readonly string[], chosen: readonly string[]) {
  const first = chosen[0] ?? null;
  let engine = settled;
  if (first !== (was[0] ?? null)) {
    const known = first === null ? null : (await people.directory(state)).user(first);
    const user = first === null ? "" : (known ?? (await found.user(state, first)));
    const call = Call.put(["task", "assignee", model.text(raw, "id")], { userId: user }).what("task");
    engine = () => found.run(state, call);
  }
  await keepAssignees(state, raw, chosen, engine);
}

/** No engine call. */
const settled = (): Promise<unknown> => Promise.resolve();

async function assigneeAdd(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const [wanted, person] = pathTuple(c, [
    ["task", "string"],
    ["person", "uuid"],
  ]);
  const found = await caller(state, actor, "Write");
  const raw = await found.task(state, wanted);
  const was = await found.assignedTo(state, raw);
  if (!was.includes(person)) {
    if (was.length >= assignees.MAX_ASSIGNEES) {
      throw OmzError.badRequest(
        "tasks_too_many_assignees",
        `a task has at most ${assignees.MAX_ASSIGNEES} assignees`,
      );
    }
    await found.assignee(state, person, "person");
    await reassign(state, found, raw, was, [...was, person]);
  }
  return reassigned(state, c, found, raw, was);
}

async function assigneeRemove(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const [wanted, person] = pathTuple(c, [
    ["task", "string"],
    ["person", "uuid"],
  ]);
  const found = await caller(state, actor, "Write");
  const raw = await found.task(state, wanted);
  const was = await found.assignedTo(state, raw);
  if (was.includes(person)) {
    await reassign(
      state,
      found,
      raw,
      was,
      was.filter((other) => other !== person),
    );
  }
  return reassigned(state, c, found, raw, was);
}

/** The answer of an assignee operation on engine task `raw`, which had the assignees `was`. */
async function reassigned(
  state: AppState,
  c: Context<OmzEnv>,
  found: Caller,
  raw: Json,
  was: readonly string[],
): Promise<Response> {
  const now = await found.run(state, Call.get(["task", model.text(raw, "id")]).what("task"));
  const task = await found.full(state, now);
  await assigned(state, actorOf(c), found, task, was);
  found.tell("task.updated", task.project_id, task);
  return json(c, task);
}

/** Gives task `id` exactly the labels `wanted`, by the ids people pick from. */
async function setLabels(state: AppState, found: Caller, id: string, wanted: readonly string[]): Promise<void> {
  const known = await found.labels(state);
  const picked: Label[] = wanted.map((one) => {
    const label = known.find((candidate) => candidate.id === one);
    if (label === undefined) {
      throw OmzError.field("unknown_label", "label_ids", "This label does not exist");
    }
    return label;
  });
  const onTask = await found.run(state, Call.get(["label", "task", id]).what("task"));
  const copies = model.items(onTask);
  for (const copy of copies) {
    if (!picked.some((label) => label.name === model.text(copy, "name"))) {
      await found.run(state, Call.delete(["label", model.text(copy, "id"), "task"]).what("label"));
    }
  }
  for (const label of picked) {
    if (!copies.some((copy) => model.text(copy, "name") === label.name)) {
      await found.run(state, Call.put(["label", label.id, "task"], { taskId: id }).what("label"));
    }
  }
}

async function deleteTask(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const wanted = pathParam(c, "task");
  const found = await caller(state, actor, "Write");
  const raw = await found.task(state, wanted);
  const id = model.text(raw, "id");
  await found.run(state, Call.delete(["task", id]).what("task"));
  await assignees.forget(state.db().sql, id);
  live.publish({
    kind: "task.deleted",
    project_id: model.maybeText(raw, "projectId"),
    task_id: id,
    ref: null,
    actor_id: found.person,
  });
  return c.body(null, 204);
}

/** How many projects `tasks.mine` reads at once. */
const MINE_PROJECTS_AT_ONCE = 6;

/**
 * The caller's tasks across every open project, in project order and then page order.
 * The reads that do not need each other run at once, and so do up to 6 projects.
 * The results join in the order a loop would have made, and the first error in that order wins.
 */
async function mine(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const query = queryParams(c, PageQuerySchema);
  const found = await caller(state, actor, "Read");
  const pool = state.db().sql;
  const me = found.person.toLowerCase();
  // Where the person is on tasks after the first place, the engine cannot filter: those projects read every task.
  // It is needed only once there are open projects, so its error counts only then.
  const laterAll = assignees.laterProjects(pool, me);
  laterAll.catch(() => undefined);
  const [directory, user, labels, projects] = await allInOrder([
    people.directory(state),
    found.user(state, found.person),
    found.labels(state),
    found.projects(state),
  ]);
  const open = projects.filter((project) => get(project, "archivedAt") == null);
  const later = open.length === 0 ? new Set<string>() : await laterAll;
  const perProject = await mapInOrder(open, MINE_PROJECTS_AT_ONCE, async (project) => {
    const key = model.text(project, "slug");
    const id = model.text(project, "id");
    const everyTask = later.has(id);
    const mineHere: Task[] = [];
    let page = 1;
    for (;;) {
      let call = Call.get(["task", "tasks", id]);
      if (!everyTask) {
        call = call.query("assigneeId", user);
      }
      call = call.query("page", String(page)).query("limit", String(ENGINE_PAGE)).what("project");
      const [raws, pages] = await found.enginePage(state, call);
      const tasks = await assignees.fill(
        pool,
        raws.map((raw) => labelled(raw, key, directory, labels)),
      );
      mineHere.push(...(everyTask ? tasks.filter((task) => task.assignee_ids.includes(me)) : tasks));
      if (page >= pages) {
        break;
      }
      page = Math.min(page + 1, U32_MAX);
    }
    return mineHere;
  });
  const all: Task[] = perProject.flat();
  return json(c, pageOf(slice(all, pageQueryList(query))));
}

async function search(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const query = queryParams(c, SearchQuerySchema);
  const q = query.q.trim();
  if (q === "") {
    throw bad("invalid_query", "q is required");
  }
  const limit = query.limit ?? 20;
  const hits = await find(state, actor, q, limit, query.project ?? null);
  return json(c, pageOf<Hit>([hits, null]));
}

/**
 * The tasks the engine finds for `q` as `actor`, best first: at most `limit`, and never more than 50.
 * `project` is an id or key. `mentions.search` finds tasks through this too.
 */
export async function find(
  state: AppState,
  actor: Actor,
  q: string,
  limit: number,
  project: string | null,
): Promise<Hit[]> {
  const found = await caller(state, actor, "Read");
  let call = Call.get(["search"])
    .query("q", q)
    .query("workspaceId", found.workspace())
    .query("type", "tasks")
    .query("limit", String(Math.min(Math.max(limit, 1), SEARCH_LIMIT)));
  if (project !== null) {
    call = call.query("projectId", model.text(await found.project(state, project), "id"));
  }
  const answer = await found.run(state, call);
  return model.items(get(answer, "results") ?? null).map((raw) => model.hit(raw));
}

async function commentsList(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const wanted = pathParam(c, "task");
  const query = queryParams(c, PageQuerySchema);
  const found = await caller(state, actor, "Read");
  const id = model.text(await found.task(state, wanted), "id");
  const answer = await found.run(state, Call.get(["comment", id]).what("task"));
  const directory = await people.directory(state);
  const all: Comment[] = model.items(answer).map((raw) => model.comment(raw, directory));
  all.sort((a, b) => compareBytes(a.created_at, b.created_at));
  return json(c, pageOf(slice(all, pageQueryList(query))));
}

export interface NewComment {
  /** Text with mentions written `@[Name](person:<uuid>)`; mentioned people are notified. */
  body: string;
}

export const NewCommentSchema = strictStruct("NewComment", {
  body: string().describe("Text with mentions written `@[Name](person:<uuid>)`; mentioned people are notified."),
});

export function bodyOf(body: string): string {
  if (body.trim() === "") {
    throw OmzError.field("invalid_body", "body", "Write a comment");
  }
  return body;
}

async function commentCreate(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const wanted = pathParam(c, "task");
  const input: NewComment = await jsonBody(c, NewCommentSchema);
  const body = bodyOf(input.body);
  const found = await caller(state, actor, "Write");
  const id = model.text(await found.task(state, wanted), "id");
  const content = await found.engineText(state, body);
  const made = await found.run(state, Call.post(["comment", id], { content }).what("task"));
  const directory = await people.directory(state);
  const comment = model.comment(made, directory);
  found.tellComment("comment.created", made);
  return json(c, comment, 201);
}

async function commentUpdate(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const comment = pathParam(c, "comment");
  const input: NewComment = await jsonBody(c, NewCommentSchema);
  const body = bodyOf(input.body);
  const found = await caller(state, actor, "Write");
  const content = await found.engineText(state, body);
  const edited = await found.run(state, Call.put(["comment", comment], { content }).what("comment"));
  const directory = await people.directory(state);
  found.tellComment("comment.updated", edited);
  return json(c, model.comment(edited, directory));
}

async function commentDelete(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const comment = pathParam(c, "comment");
  const found = await caller(state, actor, "Write");
  const gone = await found.run(state, Call.delete(["comment", comment]).what("comment"));
  found.tellComment("comment.deleted", gone);
  return c.body(null, 204);
}

async function activityList(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const wanted = pathParam(c, "task");
  const query = queryParams(c, PageQuerySchema);
  const found = await caller(state, actor, "Read");
  const id = model.text(await found.task(state, wanted), "id");
  const answer = await found.run(state, Call.get(["activity", id]).what("task"));
  const directory = await people.directory(state);
  const all: Activity[] = model.items(answer).map((raw) => model.activity(raw, directory));
  all.sort((a, b) => compareBytes(b.created_at, a.created_at));
  return json(c, pageOf(slice(all, pageQueryList(query))));
}

async function labelsList(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const workspace = pathParam(c, "workspace");
  const query = queryParams(c, PageQuerySchema);
  const found = await caller(state, actor, "Read");
  found.inWorkspace(workspace);
  const all = await found.labels(state);
  all.sort((a, b) => compareBytes(a.name, b.name));
  return json(c, pageOf(sliceOr(all, pageQueryList(query), MAX_LIMIT)));
}

export interface NewLabel {
  name: string;
  /** A `#rrggbb` colour. */
  color: string;
}

export const NewLabelSchema = strictStruct("NewLabel", { name: string(), color: string().describe(COLOR) });

export function colorOf(color: string): string {
  if (!/^#[0-9A-Fa-f]{6}$/.test(color)) {
    throw OmzError.field("invalid_color", "color", "Use #rrggbb, such as #3366ff");
  }
  return color.toLowerCase();
}

async function labelCreate(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const workspace = pathParam(c, "workspace");
  const input: NewLabel = await jsonBody(c, NewLabelSchema);
  const name = nameOf(input.name);
  const color = colorOf(input.color);
  const found = await caller(state, actor, "Write");
  found.inWorkspace(workspace);
  if ((await found.labels(state)).some((label) => label.name === name)) {
    throw labelExists(name);
  }
  const made = await found.run(
    state,
    Call.post(["label"], { color, name, workspaceId: found.workspace() }).what("label"),
  );
  found.tellLabels("label.created");
  return json(c, model.label(made), 201);
}

function labelExists(name: string): OmzError {
  return OmzError.conflict("label_exists", `there is already a label ${name}`);
}

export interface LabelPatch {
  name?: string | null;
  /** A `#rrggbb` colour. */
  color?: string | null;
}

export const LabelPatchSchema = strictStruct("LabelPatch", {
  name: optionalString,
  color: optionalString.describe(COLOR),
});

async function labelUpdate(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const [workspace, labelId] = pathTuple(c, [
    ["workspace", "string"],
    ["label", "string"],
  ]);
  const input: LabelPatch = await jsonBody(c, LabelPatchSchema);
  const name = input.name == null ? null : nameOf(input.name);
  const color = input.color == null ? null : colorOf(input.color);
  const found = await caller(state, actor, "Write");
  found.inWorkspace(workspace);
  const known = await found.labels(state);
  const old = known.find((one) => one.id === labelId);
  if (old === undefined) {
    throw OmzError.notFound("label");
  }
  const renamed: Label = { ...old, name: name ?? old.name, color: color ?? old.color };
  if (known.some((other) => other.id !== renamed.id && other.name === renamed.name)) {
    throw labelExists(renamed.name);
  }
  const body = { color: renamed.color, name: renamed.name };
  await found.run(state, Call.put(["label", renamed.id], body).what("label"));
  const all = await found.engineLabels(state);
  for (const copy of model.staleCopies(all, old.name, [renamed.name, renamed.color])) {
    await found.run(state, Call.put(["label", copy], body).what("label"));
  }
  const data = { color: renamed.color, name: renamed.name, was: old.name };
  await audit.record(state.db().sql, actor, "tasks.label.update", `tasks/labels/${renamed.id}`, data);
  found.tellLabels("label.updated");
  return json(c, renamed);
}

async function labelDelete(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const [workspace, labelId] = pathTuple(c, [
    ["workspace", "string"],
    ["label", "string"],
  ]);
  const found = await caller(state, actor, "Write");
  found.inWorkspace(workspace);
  const label = await knownLabel(state, found, labelId);
  await found.dropLabel(state, label.id);
  const all = await found.engineLabels(state);
  for (const copy of model.staleCopies(all, label.name, null)) {
    await found.run(state, Call.delete(["label", copy]).what("label"));
  }
  const data = { name: label.name, tasks: label.task_count ?? null };
  await audit.record(state.db().sql, actor, "tasks.label.delete", `tasks/labels/${label.id}`, data);
  found.tellLabels("label.deleted");
  return c.body(null, 204);
}

/** The label people pick from with id `wanted`. */
async function knownLabel(state: AppState, found: Caller, wanted: string): Promise<Label> {
  const label = (await found.labels(state)).find((one) => one.id === wanted);
  if (label === undefined) {
    throw OmzError.notFound("label");
  }
  return label;
}

async function labelAttach(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const [wanted, labelId] = pathTuple(c, [
    ["task", "string"],
    ["label", "string"],
  ]);
  const found = await caller(state, actor, "Write");
  const raw = await found.task(state, wanted);
  const label = await knownLabel(state, found, labelId);
  await found.run(
    state,
    Call.put(["label", label.id, "task"], { taskId: model.text(raw, "id") }).what("label"),
  );
  const task = await found.full(state, raw);
  found.tell("task.updated", task.project_id, task);
  return json(c, task);
}

async function labelDetach(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const [wanted, labelId] = pathTuple(c, [
    ["task", "string"],
    ["label", "string"],
  ]);
  const found = await caller(state, actor, "Write");
  const raw = await found.task(state, wanted);
  const label = await knownLabel(state, found, labelId);
  const onTask = await found.run(state, Call.get(["label", "task", model.text(raw, "id")]).what("task"));
  for (const copy of model.items(onTask).filter((one) => model.text(one, "name") === label.name)) {
    await found.run(state, Call.delete(["label", model.text(copy, "id"), "task"]).what("label"));
  }
  const task = await found.full(state, raw);
  found.tell("task.updated", task.project_id, task);
  return json(c, task);
}

export interface NewLink {
  /** An `http` or `https` URL. */
  url: string;
  title?: string | null;
}

export const NewLinkSchema = strictStruct("NewLink", {
  url: string().describe("An `http` or `https` URL."),
  title: optionalString,
});

/** The URL of `text` as the URL standard writes it, when it is an `http` or `https` URL. */
export function webUrl(text: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(text.trim());
  } catch {
    return null;
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
}

async function linkAdd(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const wanted = pathParam(c, "task");
  const input: NewLink = await jsonBody(c, NewLinkSchema);
  const parsed = webUrl(input.url);
  if (parsed === null) {
    throw OmzError.field("invalid_url", "url", "Use an http or https URL");
  }
  const found = await caller(state, actor, "Write");
  const raw = await found.task(state, wanted);
  const id = model.text(raw, "id");
  const body: Record<string, Json> = {};
  const title = input.title == null ? "" : input.title.trim();
  if (title !== "") {
    body.title = title;
  }
  body.url = parsed;
  const made = await found.run(state, Call.post(["external-link", "task", id], body).what("task"));
  live.publish({
    kind: "task.updated",
    project_id: model.maybeText(raw, "projectId"),
    task_id: id,
    ref: null,
    actor_id: found.person,
  });
  return json(c, model.link(made), 201);
}

async function linkRemove(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const [wanted, link] = pathTuple(c, [
    ["task", "string"],
    ["link", "string"],
  ]);
  const found = await caller(state, actor, "Write");
  const raw = await found.task(state, wanted);
  const id = model.text(raw, "id");
  await found.run(state, Call.delete(["external-link", "task", id, link]).what("link"));
  await audit.record(state.db().sql, actor, "tasks.link.remove", `tasks/items/${id}`, { link });
  live.publish({
    kind: "task.updated",
    project_id: model.maybeText(raw, "projectId"),
    task_id: id,
    ref: null,
    actor_id: found.person,
  });
  return c.body(null, 204);
}

/** How the task engine is doing. */
export interface EngineStatus {
  /** Tasks is turned on. */
  enabled: boolean;
  /** The server runs the engine; `false` for an adopted engine, `null` before it first started. */
  managed: boolean | null;
  /** Where the server reaches the engine. */
  engine_url: string | null;
  /** The engine image a managed engine runs. */
  image: string;
  /** The engine answered its health check just now. */
  healthy: boolean;
  /** The engine workspace every project lives in. */
  workspace_id: string | null;
  /** People with an engine account. */
  people: number;
  /** People whose engine key the server holds. */
  keys: number;
  /** Projects whose events reach the server. */
  hooked_projects: number;
  /** Where the engine sends events. */
  hook_url: string | null;
  /**
   * Why the engine is not in step: what failed on the server's last pass, such as a database user
   * without `CREATEROLE` or `CREATEDB`; `null` once a pass works.
   */
  problem: engines.EngineProblem | null;
}

async function adminStatus(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const pool = state.db().sql;
  const endpoint = await settings.get(pool, ENDPOINT_SETTING, EndpointSchema);
  let healthy = false;
  if (endpoint != null) {
    let kaneo: Kaneo | null = null;
    try {
      kaneo = new Kaneo(state.http(), endpoint.url, endpoint.origin);
    } catch {
      kaneo = null;
    }
    healthy = kaneo === null ? false : await kaneo.healthy();
  }
  const workspace = await bridge.workspace(state);
  const [peopleCount, keys] = await people.counts(state);
  const rows = await pool.unsafe("SELECT count(*) FROM omz.tasks_hooks");
  const hooked = Number((rows[0] as Record<string, unknown> | undefined)?.count ?? 0);
  let hookUrl: string | null;
  try {
    hookUrl = await hooks.url(state);
  } catch {
    hookUrl = null;
  }
  const status: EngineStatus = {
    enabled: state.module(ID)?.state() === "enabled",
    managed: endpoint == null ? null : endpoint.managed,
    engine_url: endpoint == null ? null : endpoint.url,
    image: images.KANEO,
    healthy,
    workspace_id: workspace ?? null,
    people: Number(peopleCount),
    keys: Number(keys),
    hooked_projects: hooked,
    hook_url: hookUrl,
    problem: engines.problem(ID) ?? null,
  };
  return json(c, status);
}

async function adminSync(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const connected = await bridge.connect(state);
  const synced: Synced = await people.sync(state, connected);
  await hooks.reconcile(state, connected);
  return json(c, synced);
}

// Helpers for the engine's JSON and Rust's string rules.

const U32_MAX = 4_294_967_295;

const isObject = model.isMap;
const get = model.get;

/** `str::to_ascii_uppercase`. */
function asciiUpper(text: string): string {
  return text.replace(/[a-z]/g, (letter) => letter.toUpperCase());
}

/** `str::eq_ignore_ascii_case`. */
function asciiEqualIgnoreCase(a: string, b: string): boolean {
  return a.length === b.length && asciiUpper(a) === asciiUpper(b);
}

/** Rust's `String` order: by UTF-8 bytes. */
function compareBytes(a: string, b: string): number {
  if (a === b) return 0;
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** The keys of a `serde_json::Map`, which keeps them sorted. */
function sortedObject(body: Record<string, Json>): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (const key of Object.keys(body).toSorted(compareBytes)) {
    out[key] = body[key];
  }
  return out;
}
