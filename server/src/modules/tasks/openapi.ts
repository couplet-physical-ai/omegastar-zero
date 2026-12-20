// The tasks module's OpenAPI fragment corresponds to utoipa's `TasksApi` and is generated from Zod.
// Routes validate requests with the request-body and query schemas.
// Response types get Zod schemas for documentation only.

import { z } from "zod";

import { F64, i64, moduleOpenApi, named, type OpenApi, OpenApiRegistry, u32 } from "../../core/index.ts";
import type { engines } from "../services/index.ts";
import {
  type EngineStatus as EngineStatusT,
  LabelPatchSchema,
  NewCommentSchema,
  NewLabelSchema,
  NewLinkSchema,
  NewProjectSchema,
  NewTaskSchema,
  type PageOf,
  ProjectPatchSchema,
  TaskPatchSchema,
  type Workspace as WorkspaceT,
} from "./api.ts";
import type {
  Activity as ActivityT,
  Comment as CommentT,
  Hit as HitT,
  Label as LabelT,
  Link as LinkT,
  Project as ProjectT,
  Status as StatusT,
  Task as TaskT,
} from "./model.ts";
import {
  PageQuerySchema,
  PrioritySchema,
  ProjectsQuerySchema,
  SearchQuerySchema,
  SortOrderSchema,
  TaskSortSchema,
  TasksQuerySchema,
} from "./params.ts";
import type { Synced as SyncedT } from "./people.ts";

/**
 * `T` as utoipa documents it: the `Option` fields `K` are optional (left out of `required`) and nullable,
 * though the server always writes them.
 */
type Doc<T, K extends keyof T> = Omit<T, K> & { [P in K]?: T[P] | null };

type LabelDoc = Doc<LabelT, "task_count">;

/** `{"items": [...], "next_cursor": ...}` of `item`. */
function page<T>(item: z.ZodType<T>) {
  return z.object({ items: z.array(item), next_cursor: z.string().nullish() }) satisfies z.ZodType<
    Doc<PageOf<T>, "next_cursor">
  >;
}

/** A JSON body of `schema`. */
function body(schema: z.ZodType) {
  return { content: { "application/json": { schema } }, required: true };
}

/** A 200 or 201 answer of `schema`. */
function answer(schema: z.ZodType) {
  return { description: "", content: { "application/json": { schema } } };
}

/**
 * Declares schemas and operations on the first `openapi()` call.
 * Module files import each other in a cycle, so `api.ts` schemas may not be initialized when this file loads.
 */
function declare(): OpenApiRegistry {
  const registry = new OpenApiRegistry();

  // Requests: api.ts's and params.ts's schemas, registered as they are.

  const Priority = named(registry, "Priority", PrioritySchema);
  registry.register("TaskSort", TaskSortSchema);
  registry.register("SortOrder", SortOrderSchema);
  const LabelPatch = registry.register("LabelPatch", LabelPatchSchema);
  const NewComment = registry.register("NewComment", NewCommentSchema);
  const NewLabel = registry.register("NewLabel", NewLabelSchema);
  const NewLink = registry.register("NewLink", NewLinkSchema);
  const NewProject = registry.register("NewProject", NewProjectSchema);
  const NewTask = registry.register("NewTask", NewTaskSchema);
  const ProjectPatch = registry.register("ProjectPatch", ProjectPatchSchema);
  const TaskPatch = registry.register("TaskPatch", TaskPatchSchema);

  // Answers, for the document only.

  const Activity = registry.register(
    "Activity",
    z
      .object({
        id: z.string(),
        task_id: z.string(),
        kind: z.string().describe("`created`, `comment`, `status_changed`, `title_changed`, `assignee_changed`, ..."),
        data: z
          .custom<Record<string, unknown>>((v) => typeof v === "object" && v !== null)
          .openapi({ type: "object" })
          .describe('What changed, such as `{"oldStatus": "to-do", "newStatus": "done"}`.'),
        created_at: z.string(),
        actor_id: z.uuid().nullish(),
        body: z.string().nullish().describe("A comment's text, for `comment`."),
      })
      .describe("Something that happened to a task, newest first.") satisfies z.ZodType<
      Doc<ActivityT, "actor_id" | "body">
    >,
  );

  const Comment = registry.register(
    "Comment",
    z
      .object({
        id: z.string(),
        task_id: z.string(),
        body: z.string().describe("Text with mentions written `@[Name](person:<uuid>)`."),
        created_at: z.string(),
        updated_at: z.string(),
        author_id: z.uuid().nullish(),
      })
      .describe("A comment on a task.") satisfies z.ZodType<Doc<CommentT, "author_id">>,
  );

  const EngineProblem = registry.register(
    "EngineProblem",
    z
      .object({
        code: z.string().describe("The error code, such as `engine_database_unavailable`."),
        message: z.string(),
        hint: z.string().describe("What an admin does about it."),
      })
      .describe(
        "What kept an engine from running on its last pass, such as a database user without `CREATEROLE`.",
      ) satisfies z.ZodType<engines.EngineProblem>,
  );

  const EngineStatus = registry.register(
    "EngineStatus",
    z
      .object({
        enabled: z.boolean().describe("Tasks is turned on."),
        image: z.string().describe("The engine image a managed engine runs."),
        healthy: z.boolean().describe("The engine answered its health check just now."),
        people: i64().describe("People with an engine account."),
        keys: i64().describe("People whose engine key the server holds."),
        hooked_projects: i64().describe("Projects whose events reach the server."),
        engine_url: z.string().nullish().describe("Where the server reaches the engine."),
        hook_url: z.string().nullish().describe("Where the engine sends events."),
        managed: z
          .boolean()
          .nullish()
          .describe(
            "The server runs the engine; `false` for an adopted engine, `null` before it first started.",
          ),
        problem: z
          .union([
            EngineProblem.describe(
              "Why the engine is not in step: what failed on the server's last pass, such as a database user\n" +
                "without `CREATEROLE` or `CREATEDB`; `null` once a pass works.",
            ),
            z.null(),
          ])
          .optional(),
        workspace_id: z.string().nullish().describe("The engine workspace every project lives in."),
      })
      .describe("How the task engine is doing.") satisfies z.ZodType<
      Doc<EngineStatusT, "engine_url" | "hook_url" | "managed" | "problem" | "workspace_id">
    >,
  );

  const Hit = registry.register(
    "Hit",
    z
      .object({
        id: z.string(),
        ref: z.string(),
        title: z.string(),
        project_id: z.string(),
        status: z.string(),
        priority: Priority,
      })
      .describe("A task found by `tasks.search`.") satisfies z.ZodType<HitT>,
  );

  const Label = registry.register(
    "Label",
    z
      .object({
        id: z.string(),
        name: z.string(),
        color: z.string().describe("A `#rrggbb` colour."),
        task_count: z
          .int()
          .min(0)
          .nullish()
          .describe("How many tasks carry it; only in `tasks.labels` and on label writes."),
      })
      .describe("A label on a task, or one of the labels people pick from.") satisfies z.ZodType<LabelDoc>,
  );

  const Link = registry.register(
    "Link",
    z
      .object({ id: z.string(), url: z.string(), title: z.string() })
      .describe("A link from a task to something outside it.") satisfies z.ZodType<LinkT>,
  );

  const Project = registry.register(
    "Project",
    z
      .object({
        id: z.string(),
        key: z.string().describe("Short upper-case key that prefixes its task refs, such as `LAU` in `LAU-2`."),
        name: z.string(),
        icon: z.string().describe("An icon name, such as `Layout`."),
        description: z.string(),
        archived: z.boolean(),
        created_at: z.string(),
      })
      .describe("A project: a board of tasks with its own key and statuses.") satisfies z.ZodType<ProjectT>,
  );

  const Status = registry.register(
    "Status",
    z
      .object({
        id: z.string().describe("What `status` fields hold, such as `in-progress`."),
        name: z.string(),
        position: i64(),
        is_final: z.boolean().describe("Tasks here are done."),
      })
      .describe("A status a task can be in: a column of its project's board.") satisfies z.ZodType<StatusT>,
  );

  const Synced = registry.register(
    "Synced",
    z
      .object({
        created: u32(),
        updated: u32(),
        deactivated: u32(),
        reactivated: u32(),
        failed: u32().describe("People the engine refused; the next sync tries them again."),
      })
      .describe("What one people sync changed in the engine.") satisfies z.ZodType<SyncedT>,
  );

  const Task = registry.register(
    "Task",
    z
      .object({
        id: z.string(),
        ref: z
          .string()
          .describe(
            "The project key and number, such as `LAU-2`; every `{task}` path parameter takes it in place of the id.",
          ),
        number: i64(),
        project_id: z.string(),
        title: z.string(),
        description: z.string().describe("Text with mentions written `@[Name](person:<uuid>)`."),
        status: z.string().describe("A status id of the project, such as `to-do`."),
        priority: Priority,
        labels: z.array(Label),
        links: z.array(Link),
        // An `f64` the server writes as serde_json does: core's `F64`.
        position: z
          .custom<F64>((v) => v instanceof F64)
          .openapi({ type: "number", format: "double" })
          .describe("Order within its status."),
        created_at: z.string(),
        updated_at: z
          .string()
          .describe("When it last changed, as far as the engine tells: `created_at` when it does not."),
        assignee_ids: z
          .array(z.uuid())
          .describe("Everyone the task is assigned to, in order; `[]` when nobody is. `assignee_id` is the first of them."),
        assignee_id: z.uuid().nullish().describe("The person the task is assigned to."),
        creator_id: z.uuid().nullish().describe("The person who created it."),
        due_date: z.string().nullish().describe("`YYYY-MM-DD`."),
        start_date: z.string().nullish().describe("`YYYY-MM-DD`."),
      })
      .describe("A task.") satisfies z.ZodType<
    Omit<Doc<TaskT, "assignee_id" | "creator_id" | "due_date" | "start_date">, "labels"> & { labels: LabelDoc[] }
  >,
  );

  const Workspace = registry.register(
    "Workspace",
    z
      .object({ id: z.string(), name: z.string() })
      .describe("The space every project lives in. There is one.") satisfies z.ZodType<WorkspaceT>,
  );

  const ActivityPage = registry.register("ActivityPage", page(Activity));
  const CommentPage = registry.register("CommentPage", page(Comment));
  const HitPage = registry.register("HitPage", page(Hit));
  const LabelPage = registry.register("LabelPage", page(Label));
  const ProjectPage = registry.register("ProjectPage", page(Project));
  const StatusPage = registry.register("StatusPage", page(Status));
  const TaskPage = registry.register("TaskPage", page(Task));
  const WorkspacePage = registry.register("WorkspacePage", page(Workspace));

  // Path parameters.

  const commentParam = { comment: z.string().openapi({ param: { description: "Comment id" } }) };
  const taskParam = { task: z.string().openapi({ param: { description: "Task id or ref, such as LAU-2" } }) };
  const labelParam = { label: z.string().openapi({ param: { description: "Label id from tasks.labels" } }) };
  const personParam = { person: z.uuid().openapi({ param: { description: "Person id" } }) };
  const linkParam = { link: z.string().openapi({ param: { description: "Link id from the task's links" } }) };
  const projectParam = { project: z.string().openapi({ param: { description: "Project id or key" } }) };
  const workspaceParam = {
    workspace: z.string().openapi({ param: { description: "Workspace id from tasks.workspaces" } }),
  };

  const NO_CONTENT = { "204": { description: "" } };

  // Operations.

  registry.registerPath({
    method: "get",
    path: "/api/v1/tasks/admin/status",
    tags: ["tasks"],
    summary: "Show how the task engine is doing (admin)",
    operationId: "tasks.admin_status",
    responses: { "200": answer(EngineStatus) },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/tasks/admin/sync",
    tags: ["tasks"],
    summary: "Bring the engine's people and project webhooks in line now (admin)",
    description: "The server does this every minute on its own.",
    operationId: "tasks.admin_sync",
    responses: { "200": answer(Synced) },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/tasks/comments/{comment}",
    tags: ["tasks"],
    summary: "Delete your comment",
    description: "Only its author may; anyone else gets 404.",
    operationId: "tasks.comment_delete",
    request: { params: z.object(commentParam) },
    responses: NO_CONTENT,
  });

  registry.registerPath({
    method: "patch",
    path: "/api/v1/tasks/comments/{comment}",
    tags: ["tasks"],
    summary: "Edit your comment",
    description: "Only its author may; anyone else gets 404.",
    operationId: "tasks.comment_update",
    request: { params: z.object(commentParam), body: body(NewComment) },
    responses: { "200": answer(Comment) },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/tasks/items/{task}",
    tags: ["tasks"],
    summary: "Get a task by id or ref",
    operationId: "tasks.get",
    request: { params: z.object(taskParam) },
    responses: { "200": answer(Task) },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/tasks/items/{task}",
    tags: ["tasks"],
    summary: "Delete a task with its comments",
    operationId: "tasks.delete",
    request: { params: z.object(taskParam) },
    responses: NO_CONTENT,
  });

  registry.registerPath({
    method: "patch",
    path: "/api/v1/tasks/items/{task}",
    tags: ["tasks"],
    summary: "Change a task's title, description, status, priority, assignee, dates or labels",
    description:
      "Fields left out stay as they are; `null` clears `assignee_id`, `due_date` and `start_date`, and `label_ids` replaces the set. A new assignee and newly mentioned people are notified.",
    operationId: "tasks.update",
    request: { params: z.object(taskParam), body: body(TaskPatch) },
    responses: { "200": answer(Task) },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/tasks/items/{task}/activity",
    tags: ["tasks"],
    summary: "List what happened to a task, newest first",
    operationId: "tasks.activity",
    request: { params: z.object(taskParam), query: PageQuerySchema },
    responses: { "200": answer(ActivityPage) },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/tasks/items/{task}/comments",
    tags: ["tasks"],
    summary: "List a task's comments, oldest first",
    operationId: "tasks.comments",
    request: { params: z.object(taskParam), query: PageQuerySchema },
    responses: { "200": answer(CommentPage) },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/tasks/items/{task}/comments",
    tags: ["tasks"],
    summary: "Comment on a task",
    description: "The assignee and the people mentioned are notified.",
    operationId: "tasks.comment",
    request: { params: z.object(taskParam), body: body(NewComment) },
    responses: { "201": answer(Comment) },
  });

  registry.registerPath({
    method: "put",
    path: "/api/v1/tasks/items/{task}/labels/{label}",
    tags: ["tasks"],
    summary: "Put a label on a task",
    operationId: "tasks.label_attach",
    request: { params: z.object({ ...taskParam, ...labelParam }) },
    responses: { "200": answer(Task) },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/tasks/items/{task}/labels/{label}",
    tags: ["tasks"],
    summary: "Take a label off a task",
    operationId: "tasks.label_detach",
    request: { params: z.object({ ...taskParam, ...labelParam }) },
    responses: { "200": answer(Task) },
  });

  registry.registerPath({
    method: "put",
    path: "/api/v1/tasks/items/{task}/assignees/{person}",
    tags: ["tasks"],
    summary: "Assign a task to one more person",
    description:
      "They join the end of `assignee_ids` and are notified. Someone already assigned stays where they are. `400 tasks_too_many_assignees` past 20.",
    operationId: "tasks.assignee_add",
    request: { params: z.object({ ...taskParam, ...personParam }) },
    responses: { "200": answer(Task) },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/tasks/items/{task}/assignees/{person}",
    tags: ["tasks"],
    summary: "Take one person off a task's assignees",
    description: "The others keep their order; when the first goes, the next becomes `assignee_id`.",
    operationId: "tasks.assignee_remove",
    request: { params: z.object({ ...taskParam, ...personParam }) },
    responses: { "200": answer(Task) },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/tasks/items/{task}/links",
    tags: ["tasks"],
    summary: "Link a task to a web page",
    operationId: "tasks.link_add",
    request: { params: z.object(taskParam), body: body(NewLink) },
    responses: { "201": answer(Link) },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/tasks/items/{task}/links/{link}",
    tags: ["tasks"],
    summary: "Remove a link from a task",
    operationId: "tasks.link_remove",
    request: { params: z.object({ ...taskParam, ...linkParam }) },
    responses: NO_CONTENT,
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/tasks/mine",
    tags: ["tasks"],
    summary: "List the tasks assigned to you in every project, done ones included",
    description: "Projects that are archived are left out.",
    operationId: "tasks.mine",
    request: { query: PageQuerySchema },
    responses: { "200": answer(TaskPage) },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/tasks/projects",
    tags: ["tasks"],
    summary: "List projects, archived ones included",
    operationId: "tasks.projects",
    request: { query: ProjectsQuerySchema },
    responses: { "200": answer(ProjectPage) },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/tasks/projects",
    tags: ["tasks"],
    summary: "Create a project",
    description:
      "Its statuses start as To Do, In Progress, In Review and Done. `409 project_key_taken` when another project has the key.",
    operationId: "tasks.project_create",
    request: { body: body(NewProject) },
    responses: { "201": answer(Project) },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/tasks/projects/{project}",
    tags: ["tasks"],
    summary: "Get a project by id or key",
    operationId: "tasks.project",
    request: {
      params: z.object({ project: z.string().openapi({ param: { description: "Project id or key, such as LAU" } }) }),
    },
    responses: { "200": answer(Project) },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/tasks/projects/{project}",
    tags: ["tasks"],
    summary: "Delete a project and all its tasks (admin)",
    operationId: "tasks.project_delete",
    request: { params: z.object(projectParam) },
    responses: NO_CONTENT,
  });

  registry.registerPath({
    method: "patch",
    path: "/api/v1/tasks/projects/{project}",
    tags: ["tasks"],
    summary: "Rename, re-key, describe, archive or restore a project",
    operationId: "tasks.project_update",
    request: { params: z.object(projectParam), body: body(ProjectPatch) },
    responses: { "200": answer(Project) },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/tasks/projects/{project}/columns",
    tags: ["tasks"],
    summary: "List the statuses of a project, its board columns, in order; all on one page",
    operationId: "tasks.columns",
    request: { params: z.object(projectParam) },
    responses: { "200": answer(StatusPage) },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/tasks/projects/{project}/tasks",
    tags: ["tasks"],
    summary: "List a project's tasks, grouped by status in board order",
    description: "Archived tasks are left out. Within a status, tasks follow `sort` and `order`.",
    operationId: "tasks.list",
    request: { params: z.object(projectParam), query: TasksQuerySchema },
    responses: { "200": answer(TaskPage) },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/tasks/projects/{project}/tasks",
    tags: ["tasks"],
    summary: "Create a task",
    description: "People mentioned in the description and the assignee are notified.",
    operationId: "tasks.create",
    request: { params: z.object(projectParam), body: body(NewTask) },
    responses: { "201": answer(Task) },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/tasks/search",
    tags: ["tasks"],
    summary: "Find tasks by words in their title or description",
    operationId: "tasks.search",
    request: { query: SearchQuerySchema },
    responses: { "200": answer(HitPage) },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/tasks/workspaces",
    tags: ["tasks"],
    summary: "List the workspaces projects live in; there is one",
    operationId: "tasks.workspaces",
    responses: { "200": answer(WorkspacePage) },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/tasks/workspaces/{workspace}/labels",
    tags: ["tasks"],
    summary: "List the labels people put on tasks, by name",
    description: "Without `limit`, a page holds up to 200.",
    operationId: "tasks.labels",
    request: { params: z.object(workspaceParam), query: PageQuerySchema },
    responses: { "200": answer(LabelPage) },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/tasks/workspaces/{workspace}/labels",
    tags: ["tasks"],
    summary: "Create a label",
    description: "`409 label_exists` when there is one with the name.",
    operationId: "tasks.label_create",
    request: { params: z.object(workspaceParam), body: body(NewLabel) },
    responses: { "201": answer(Label) },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/tasks/workspaces/{workspace}/labels/{label}",
    tags: ["tasks"],
    summary: "Delete a label and take it off every task",
    description:
      "`409 tasks_label_deleting` when the label is on so many tasks that the engine is still taking it off them: delete it again.",
    operationId: "tasks.label_delete",
    request: { params: z.object({ ...workspaceParam, ...labelParam }) },
    responses: NO_CONTENT,
  });

  registry.registerPath({
    method: "patch",
    path: "/api/v1/tasks/workspaces/{workspace}/labels/{label}",
    tags: ["tasks"],
    summary: "Rename or recolour a label",
    description:
      "The tasks that carry it change with it. Fields left out stay as they are. `409 label_exists` when another label has the name.",
    operationId: "tasks.label_update",
    request: { params: z.object({ ...workspaceParam, ...labelParam }), body: body(LabelPatch) },
    responses: { "200": answer(Label) },
  });

  return registry;
}

let declared: OpenApiRegistry | undefined;

/** The module's fragment of the server's OpenAPI document. */
export function openapi(): OpenApi {
  declared ??= declare();
  return moduleOpenApi(declared, {
    title: "omz-tasks",
    description: "Omegastar Zero Tasks module: projects, tasks, comments and labels on a bundled task engine",
    tags: [{ name: "tasks", description: "Projects, tasks, comments and labels" }],
  });
}
