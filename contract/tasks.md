# Tasks

The `tasks.*` operations: what the app's Tasks screens (`app/src/modules/tasks`) send and expect. The server answers them from its task engine; the engine itself, its own web UI and its ids never reach the app. People are always OMZ person ids (`omz.people.id`), never engine user ids.

Status: pinned by the app (v0.2) and confirmed by the server (`server/src/modules/tasks`), with the corrections marked *server*. A change here changes `app/src/modules/tasks/types.ts` and `api.ts` with it.

## When Tasks is not set up

The app shows "Tasks is not set up" in either case:

- `GET /api/modules` has no `tasks` entry, or has it with `enabled: false`.
- A `tasks.*` call answers `503` with `error.code` `tasks_not_set_up` (the module is on but the engine is not installed or not answering).

An admin sees how to turn it on (Settings, Modules); a member is told to ask an admin. There is no `ready` flag.

## Shapes

All times are RFC 3339 UTC. Dates are `YYYY-MM-DD`. Lists are pages, `{"items": [...], "next_cursor": "..." | null}`; pass `cursor` and `limit` (at most 200) to page. The app follows cursors up to 10 pages per list. *Server:* `tasks.list` pages hold at most 100 tasks whatever `limit` asks, and `next_cursor` carries on; `tasks.columns` is always one page; `tasks.labels` holds up to 200 when `limit` is left out.

```text
Workspace { id, name }
Project   { id, key, name, icon, description, archived, created_at }
Status    { id, name, position, is_final }          # a board column; id is the slug tasks carry
Label     { id, name, color, task_count? }          # color is #rrggbb; task_count only from tasks.labels and label writes
Link      { id, url, title }
Task      { id, ref, number, project_id, title, description, status, priority,
            assignee_id, assignee_ids: [person id], creator_id, start_date, due_date,
            labels: [Label], links: [Link], position, created_at, updated_at }
Comment   { id, task_id, author_id, body, created_at, updated_at }
```

| Field | Rule |
|-------|------|
| `Project.key` | 2 to 10 of `A-Z0-9`, starting with a letter. Unique in the workspace. |
| `Task.ref` | `<project key>-<number>`, as in `OPS-12`. What people type and what links carry. |
| `Task.status` | A `Status.id` of the task's project. A task whose status the project no longer has shows in the first column. |
| `Task.priority` | One of `no-priority`, `low`, `medium`, `high`, `urgent`. |
| `Task.assignee_id`, `creator_id`, `Comment.author_id` | OMZ person id, or `null` when the engine user maps to nobody in the directory. |
| `Task.assignee_ids` | Everyone the task is assigned to, in order; `[]` when nobody is. `assignee_id` is always its first entry (`null` for `[]`). Since 0.3.0; see [Several assignees](#several-assignees). |
| `Task.creator_id` | The person behind the first entry of the task's history, since the engine keeps no creator. Only answers about one task (`tasks.get`, `tasks.create`, `tasks.update`) carry it; in lists it is `null`. |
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
| `tasks.create` | `POST /projects/{id}/tasks` | `{title, description?, status?, priority?, assignee_id?, assignee_ids?, due_date?, label_ids?}` | `201` Task. No `status` means the first column. |
| `tasks.mine` | `GET /mine` | | page of Task assigned to the caller, every project, done ones included. A task counts when the caller is any of its assignees. |
| `tasks.get` | `GET /items/{ref}` | | Task. `{ref}` may also be the task id, so `task:` mention links (`/tasks/<id>`) open it. |
| `tasks.update` | `PATCH /items/{ref}` | any of `title, description, status, priority, assignee_id, assignee_ids, due_date, start_date, label_ids` | Task. Only fields present change; `null` clears `assignee_id`, `due_date` and `start_date`. `label_ids` replaces the set. `assignee_ids` replaces the assignees; `null` or left out keeps them. |
| `tasks.delete` | `DELETE /items/{ref}` | | `204` |
| `tasks.comments` | `GET /items/{ref}/comments` | | page of Comment, oldest first |
| `tasks.comment` | `POST /items/{ref}/comments` | `{body}` | `201` Comment, written as the caller |
| `tasks.comment_delete` | `DELETE /comments/{id}` | | `204`; only the author. *Server:* anyone else, admins too, gets `404`: the engine lets only the author delete, and deleting as someone else would record the wrong person. The app shows Delete on your own comments only. |
| `tasks.labels` | `GET /workspaces/{id}/labels` | | page of Label |
| `tasks.label_create` | `POST /workspaces/{id}/labels` | `{name, color}` | `201` Label; `409 label_exists` when the name is taken |
| `tasks.label_update` | `PATCH /workspaces/{id}/labels/{label id}` | any of `name, color` | Label. The tasks that carry it change with it. `409 label_exists` when another label has the name |
| `tasks.label_delete` | `DELETE /workspaces/{id}/labels/{label id}` | | `204`. Takes the label off every task too. `409 tasks_label_deleting` when the engine has not finished taking it off a very long list of tasks: send it again |
| `tasks.link_remove` | `DELETE /items/{ref}/links/{link id}` | | `204` |

*Server:* `tasks.projects` lists archived and open projects when `archived` is left out (`?archived=true` or `false` picks one). `tasks.project_create` also takes `icon` and answers `409 project_key_taken`; `workspace_id` may be left out. An unknown workspace id answers `404`.

Also served, not used by the app's screens yet (MCP tools and `omzero tasks ...` commands use them):

| Op | Method and path | Body | Answer |
|----|-----------------|------|--------|
| `tasks.project_update` | `PATCH /projects/{id}` | any of `name, key, icon, description, archived` | Project |
| `tasks.project_delete` | `DELETE /projects/{id}` | | `204`; `tasks:admin` |
| `tasks.search` | `GET /search?q=&project=&limit=` | | `{items: [Hit]}`, at most 50 |
| `tasks.comment_update` | `PATCH /comments/{id}` | `{body}` | Comment; only the author |
| `tasks.activity` | `GET /items/{ref}/activity` | | page of Activity `{id, task_id, kind, actor_id, body, data, created_at}`, newest first |
| `tasks.label_attach` | `PUT /items/{ref}/labels/{label id}` | | Task |
| `tasks.label_detach` | `DELETE /items/{ref}/labels/{label id}` | | Task |
| `tasks.assignee_add` | `PUT /items/{ref}/assignees/{person id}` | | Task. The person joins the end of `assignee_ids`; someone already on it stays where they are. `400 tasks_too_many_assignees` past 20. Since 0.3.0. |
| `tasks.assignee_remove` | `DELETE /items/{ref}/assignees/{person id}` | | Task. The others keep their order; when the first goes, the next becomes `assignee_id`. Someone not on it changes nothing. Since 0.3.0. |
| `tasks.link_add` | `POST /items/{ref}/links` | `{url, title?}` | `201` Link; `http` or `https` only |
| `tasks.admin_status` | `GET /admin/status` | | engine status; `tasks:admin` |
| `tasks.admin_sync` | `POST /admin/sync` | | people synced; `tasks:admin` |

Rights: reading needs `tasks:read`, writing `tasks:write` (members have both), `project_delete` and the admin ops `tasks:admin`. Every call reaches the engine as the caller, so the engine records who acted.

Saving a description or comment notifies the people it newly mentions, as [Mentions](mentions.md) describes. Notifications link to `/tasks/<task id>`.

## Several assignees

Since 0.3.0 a task has a list of assignees. Existing clients that only know `assignee_id` keep working as before.

| Write | Assignees after it |
|-------|--------------------|
| neither field | unchanged |
| `assignee_ids: [a, b]` | `[a, b]`, in that order, repeats dropped; `[]` is nobody. At most 20 (`400 tasks_too_many_assignees` on `assignee_ids`). |
| `assignee_id: a` alone | `[a]`: the only assignee, whoever else was on the task. |
| `assignee_id: null` alone | `[]` |
| both | `assignee_ids`; `assignee_id` must be its first (`null` with `[]`), else `400 tasks_assignees_mismatch` on `assignee_id`. |
| `assignee_ids: null` | unchanged, as when left out (on `tasks.create`, nobody unless `assignee_id` says) |

People who leave keep their places. On `tasks.create` and `tasks.update` the first assignee and everyone newly added must be active, else `400 tasks_person_inactive` on the field the write used (`assignee_id` or `assignee_ids`). `tasks.assignee_add` answers the same on `person`. `tasks.assignee_remove` always works, also when the next person in line has left.

Reads: `assignee_id` is `assignee_ids[0]`. The `assignee_id` filter of `tasks.list` and `tasks.mine` match a task when the person is any of its assignees. A filtered page may then hold fewer tasks than `limit`; follow `next_cursor` as usual.

Notifications: each person newly on a task hears "<who> assigned you <ref>" once, as a single assignee did before. Nobody hears about their own change, and nobody hears about being taken off. Status changes and comments reach every assignee.

### Where the list lives

The task engine, Kaneo 2.53.0, keeps one assignee per task: the `assignee_id` column of its `task` table, set by `PUT /task/assignee/{id}` and reported by its `task.assignee_changed` webhook. It has no list. So the server keeps the whole ordered list in its own table, `omz.tasks_assignees (task_id, project_id, person_id, position)`, and gives the engine the first person.

The engine stays the source of truth for that first place. Its history, its own filter by assignee and its webhook keep working on the main assignee, and a change made in the engine directly wins. A task's assignees are read as the engine's assignee followed by the other people of the stored list. No engine assignee means nobody; an engine assignee the list does not start with takes the first place and replaces the old first.

The server writes the list before it calls the engine, so the engine's `task.assignee_changed` event for a first person the server just saved is not told twice. A task with no stored list, as every task made before 0.3.0, has the engine's one assignee as a list of one: upgrading copies nothing and loses nothing. Deleting a task or a project deletes its rows.

## Live updates

`GET /api/v1/tasks/events`, signed in with `tasks:read`, is a server-sent event stream (not an operation; MCP and the CLI do not stream). Each change made through the `tasks.*` operations sends one event, named by its kind, whose data is:

```text
Change { kind, project_id, task_id, ref, actor_id }   # project_id, task_id and ref may be null
```

Kinds: `task.created`, `task.updated`, `task.deleted`, `comment.created`, `comment.updated`, `comment.deleted`, `project.created`, `project.updated`, `project.deleted`, `label.created`, `label.updated`, `label.deleted`. A `lagged` event (data: how many were missed) means the stream fell behind: reload what is on screen. The event says what changed, not the new value; the screen loads it again. Changes made in the engine directly, outside OMZ, send nothing.

## App routes

| Path | Screen |
|------|--------|
| `/tasks` | My tasks (the default) |
| `/tasks/projects` | Projects; `?new=1` opens the new project form |
| `/tasks/projects/{id}` | One project as a board or a list; `?view=board` or `?view=list` |
| `?task={ref}` on any of them | The task's side panel |
| `/tasks/{ref or id}` | Opens that task's panel on My tasks (where `task:` mentions link) |
