# Tasks

The `tasks.*` operations: what the app's Tasks screens (`app/src/modules/tasks`) send and expect. The server answers them from its task engine; the engine itself, its own web UI and its ids never reach the app. People are always OMZ person ids (`omz.people.id`), never engine user ids.

Status: pinned by the app (v0.2). The engine side confirms or corrects each shape; a change here changes `app/src/modules/tasks/types.ts` and `api.ts` with it.

## When Tasks is not set up

The app shows "Tasks is not set up" in either case:

- `GET /api/modules` has no `tasks` entry, or has it with `enabled: false`.
- A `tasks.*` call answers `503` with `error.code` `tasks_not_set_up` (the module is on but the engine is not installed or not answering).

An admin sees how to turn it on (Settings, Modules); a member is told to ask an admin. There is no `ready` flag.

## Shapes

All times are RFC 3339 UTC. Dates are `YYYY-MM-DD`. Lists are pages, `{"items": [...], "next_cursor": "..." | null}`; pass `cursor` and `limit` (at most 200) to page. The app follows cursors up to 10 pages per list.

```text
Workspace { id, name }
Project   { id, key, name, icon, description, archived, created_at }
Status    { id, name, position, is_final }          # a board column; id is the slug tasks carry
Label     { id, name, color }                       # color is #rrggbb
Link      { id, url, title }
Task      { id, ref, number, project_id, title, description, status, priority,
            assignee_id, creator_id, start_date, due_date, labels: [Label], links: [Link],
            position, created_at, updated_at }
Comment   { id, task_id, author_id, body, created_at, updated_at }
```

| Field | Rule |
|-------|------|
| `Project.key` | 2 to 10 of `A-Z0-9`, starting with a letter. Unique in the workspace. |
| `Task.ref` | `<project key>-<number>`, as in `OPS-12`. What people type and what links carry. |
| `Task.status` | A `Status.id` of the task's project. A task whose status the project no longer has shows in the first column. |
| `Task.priority` | One of `no-priority`, `low`, `medium`, `high`, `urgent`. |
| `Task.assignee_id`, `creator_id`, `Comment.author_id` | OMZ person id, or `null` when the engine user maps to nobody in the directory. |
| `Task.description`, `Comment.body` | Markdown with mentions in the [mention markup](mentions.md), `@[Name](person:<id>)`. |
| `Status.is_final` | Tasks in a final column count as done. The first final column (by `position`) is where "mark done" moves a task; the first open one is where "mark open" moves it back. |

## Operations

All under `/api/v1/tasks`, signed in. Errors use the [error envelope](errors.md).

| Op | Method and path | Body | Answer |
|----|-----------------|------|--------|
| `tasks.workspaces` | `GET /workspaces` | | page of Workspace. The app uses the first. |
| `tasks.projects` | `GET /projects?workspace=<id>` | | page of Project, archived ones included |
| `tasks.project` | `GET /projects/{id}` | | Project |
| `tasks.project_create` | `POST /projects` | `{workspace_id, name, key, description?}` | `201` Project; `409` when the key is taken |
| `tasks.columns` | `GET /projects/{id}/columns` | | page of Status |
| `tasks.list` | `GET /projects/{id}/tasks` | | page of Task |
| `tasks.create` | `POST /projects/{id}/tasks` | `{title, description?, status?, priority?, assignee_id?, due_date?, label_ids?}` | `201` Task. No `status` means the first column. |
| `tasks.mine` | `GET /mine` | | page of Task assigned to the caller, every project, done ones included |
| `tasks.get` | `GET /items/{ref}` | | Task. `{ref}` may also be the task id, so `task:` mention links (`/tasks/<id>`) open it. |
| `tasks.update` | `PATCH /items/{ref}` | any of `title, description, status, priority, assignee_id, due_date, label_ids` | Task. Only fields present change; `null` clears `assignee_id` and `due_date`. `label_ids` replaces the set. |
| `tasks.delete` | `DELETE /items/{ref}` | | `204` |
| `tasks.comments` | `GET /items/{ref}/comments` | | page of Comment, oldest first |
| `tasks.comment` | `POST /items/{ref}/comments` | `{body}` | `201` Comment, written as the caller |
| `tasks.comment_delete` | `DELETE /comments/{id}` | | `204`; only the author or an admin |
| `tasks.labels` | `GET /workspaces/{id}/labels` | | page of Label |
| `tasks.label_create` | `POST /workspaces/{id}/labels` | `{name, color}` | `201` Label |

Saving a description or comment notifies the people it newly mentions, as [Mentions](mentions.md) describes.

## App routes

| Path | Screen |
|------|--------|
| `/tasks` | My tasks (the default) |
| `/tasks/projects` | Projects; `?new=1` opens the new project form |
| `/tasks/projects/{id}` | One project as a board or a list; `?view=board` or `?view=list` |
| `?task={ref}` on any of them | The task's side panel |
| `/tasks/{ref or id}` | Opens that task's panel on My tasks (where `task:` mentions link) |
