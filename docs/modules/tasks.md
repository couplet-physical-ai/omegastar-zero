# Tasks

Tasks is projects of tasks on a board or a list, with comments, labels, links, start and due dates, and mentions. It ships turned off; an admin turns it on under **Settings → Modules**.

The work is done by a task engine, [Kaneo](https://github.com/usekaneo/kaneo) 2.53.0 (MIT), which the server runs as a service of its own. People never see Kaneo's screens. The app, the API, the MCP tools and the CLI all go through the server. It checks permissions and speaks to the engine as the person who asked.

![A project board](../assets/screens/tasks-board.png)

## Turning it on

Turning the module on starts the engine. The server makes the engine's database (`omz_tasks`, with a login of its own) and its secrets. Then it applies a Deployment, a Service and a Secret named `omz-tasks` in the server's K3s namespace. [`deploy/k3s/tasks/tasks.yaml`](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/deploy/k3s/tasks/tasks.yaml) shows what the server applies, with the secrets as placeholders.

The server's database user needs `CREATEROLE` and `CREATEDB` to make that database and login. Without them the engine never starts, task calls answer `503 tasks_not_set_up`, and `omzero tasks admin-status` says which one is missing in `problem` (`engine_database_unavailable`), as the server log does. Grant both, for example `ALTER ROLE omz CREATEROLE CREATEDB`, and the server tries again within a minute.

Install does not download the engine. Its image, `ghcr.io/usekaneo/kaneo:2.53.0` (about 500 MB), is pulled the first time the module is turned on, so that first start takes as long as the download. `omzero tasks admin-status` says when the engine answers and how many people it knows.

While the engine starts, the server makes its system account, one engine account for each active person in People, and the webhooks that bring the engine's changes back. It keeps all three in step while the module is on: people who join get an account, and people who leave are turned off in the engine. Turning the module off stops the engine and keeps its database.

Kaneo's database driver treats `sslmode=prefer` and `sslmode=require` as `verify-full`, so the server gives the engine the TLS that libpq would use with the server's own `[database] url`:

| Server's `sslmode` | The engine connects with |
|--------------------|--------------------------|
| `disable`, or `allow` and `prefer` when the server's connection is plain | `sslmode=disable` |
| `allow` and `prefer` over TLS, `require` without `sslrootcert` | `sslmode=no-verify`: TLS, the certificate unchecked |
| `require` and `verify-ca` with `sslrootcert` | the certificate checked against that root, not the host name |
| `verify-full` | the certificate checked against `sslrootcert` (or the system's roots) and the host name |

With a root certificate, the engine gets it in `DATABASE_CA` and writes it to `/tmp/omz-database-ca.pem` in its container, the file `sslrootcert` names. A native PostgreSQL with its self-signed certificate works with the default `prefer`.

## What it does

- Projects: a key of 2 to 10 letters and digits (`OPS`), a name and a description. Tasks get refs from the key: `OPS-12`. Another project in the workspace may not use the same key.
- Board and list: columns are the project's statuses. Filter by assignee, priority or words. The assignee filter finds a task for anyone on it.
- Quick add: type a title at the top of a project and press Enter. **N** gets there from anywhere on the page.
- Keyboard: the arrow keys move between cards, **Alt + ←/→** moves a card to the next column, **Enter** opens it and **X** marks it done.
- The task panel: title, status, priority, assignees, start and due dates, labels, description, links, comments and history.
- Assignees: a task can have several people on it. Cards and rows show up to three faces and a count for the rest. Take someone off with the cross on their name.
- Comments: everyone who may write comments. Each person edits and deletes only their own comments.
- Mentions: type `@` in a description or a comment to mention someone. They get a notification that links to the task. `mentions.search` finds tasks too, as `@[Title](task:<id>)`, with the engine searching as the person who asks.
- Notifications: each assignee hears about being assigned, a moved task and new comments. Adding people tells only the ones who are new to the task. Nobody hears about their own change, and nobody hears about one change twice.
- Live updates: open boards, lists and panels change on their own when someone else changes a task through the server. Changes made in the engine directly show at the next reload.
- My tasks: the tasks assigned to you, by due date, shared ones included. A task you share shows the faces of everyone on it.
- Search: find tasks by their words across the projects.

Kaneo 2.53 keeps one assignee per task. The server keeps the rest of the list itself (the table `omz.tasks_assignees`) and gives the engine the first person. So the engine's own records and filters still hold the main assignee. A change made in the engine directly wins: a new engine assignee takes the first place, and no engine assignee means nobody. Tasks from before 0.3.0 keep their one assignee as a list of one.

The engine keeps the real person behind every change, because the server calls it with that person's own engine key. A task's creator is whoever made the first entry in its history. It shows only on a single task, not in lists.

## Permissions

| Permission | Allows |
|------------|--------|
| `tasks:read` | Read projects, tasks, comments, labels and history. |
| `tasks:write` | Create and change projects, tasks, comments, labels and links. |
| `tasks:admin` | Delete projects, and see and resync the engine (`tasks.admin_status`, `tasks.admin_sync`). |

Members get read and write.

## For agents

```sh
omzero tasks workspaces
omzero tasks project-create --data '{"workspace_id": "<id>", "name": "Site rollout", "key": "OPS"}'
omzero tasks create <project id> --data '{"title": "Pour the slab", "priority": "high"}'
omzero tasks update OPS-1 --data '{"status": "in-progress", "start_date": "2026-12-20"}'
omzero tasks update OPS-1 --data '{"assignee_ids": ["0193a8c4-…", "0193a8d0-…"]}'
omzero tasks assignee-remove OPS-1 0193a8c4-…
omzero tasks comment OPS-1 --data '{"body": "@[Ada Lovelace](person:0193a8c4-…) can you sign off?"}'
omzero tasks mine
omzero tasks search --q slab
```

The MCP tools have the same names with underscores, such as `tasks_create`, `tasks_update` and `tasks_comment`. [MCP](../agents/mcp.md#tasks) and [CLI](../agents/cli.md#tasks) have more. The rules for every operation, the errors and the live updates stream are in [contract/tasks.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/tasks.md).

## Testing it

`server/src/cli/tests/tasks_live.test.ts` runs against a real engine, which it starts through the runtime on K3s beside any engine already running. It runs as root on a K3s node. A member and a `tasks:admin` work over the CLI and `omzero mcp`. The test checks that each change is recorded as the person who made it. The member gets no admin operations. A mention in a comment must reach the mentioned person through the engine's webhook. It makes two databases and removes them and the engine when it ends:

```sh
cd server
OMZ_TEST_DATABASE_URL=postgres://…@10.42.0.1:5432/… OMZ_TEST_TASKS_DAEMON_ADDRESS=10.42.0.1 \
  OMZ_TEST_TASKS_NAME=omz-test-tasks OMZ_TEST_TASKS_PORT=17645 OMZ_TEST_TASKS_DB=omz_t_tasks \
  bun test src/cli/tests/tasks_live.test.ts
```

The database URL names an address the engine's pod reaches, and `OMZ_TEST_TASKS_DAEMON_ADDRESS` is this machine's address as the pods reach it, where the engine sends its webhooks. For a browser run, `bun src/cli/tests/hold_web_app.ts` (a script run by hand, not a test) takes the same settings plus `OMZ_TEST_TASKS_UI_PORT` and serves `app/dist` on that port beside a second engine. The browser signs in as the member with the cookie `omz_session=member`, or as the admin with `omz_session=admin`. The server stops when the file `OMZ_TEST_TASKS_UI_STOP` appears. That server has no Keycloak, so the people picker and author names do not resolve there.
