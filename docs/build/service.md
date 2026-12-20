# Service module

A service module is a program in any language that runs next to the server and joins it as a first-class module. It keeps its own code, its own domain logic and its own tables. It takes everything else from Omegastar Zero: who people are, sign-in, roles and permissions, the database, the app shell, MCP and the CLI, notifications, and outside credentials.

You give the server a manifest, `omz-module.json`. The server then:

- creates a database schema for the module, owned by a PostgreSQL role of its own;
- generates the secrets the manifest asks for, and keeps them encrypted;
- runs the module as a K3s Deployment or a systemd unit, restarts it and starts it at boot;
- puts the module's API behind its own sign-in and tells the module who is calling with a signed token;
- merges the module's operations into `/api/openapi.json`, so they become MCP tools and `omzero` commands;
- adds the module's permissions to Access and its pages to the app;
- turns it on and off with the built-in modules, under **Settings → Modules**.

The [Hello service example](https://github.com/couplet-physical-ai/omegastar-zero/tree/main/examples/hello-service) does all of this in about 300 lines of TypeScript.

## Start one

From the root of a checkout, `create-module` copies the [Hello service example](https://github.com/couplet-physical-ai/omegastar-zero/tree/main/examples/hello-service) under your module's id:

```sh
node packages/create-module/bin/create-module.mjs notes --kind service --dir ../notes
cd ../notes
bun install
bun test
bun run typecheck                                 # bun test and the build do not check types
sudo NEEDRESTART_MODE=l apt-get install -y buildah  # once, on the server
bun run image                                     # builds ui/dist and dist/notes-service, then localhost/omz-notes-service:0.1.0
rm -f notes.tar                                   # buildah never writes over an archive
buildah push localhost/omz-notes-service:0.1.0 docker-archive:notes.tar:localhost/omz-notes-service:0.1.0
sudo k3s ctr --namespace k8s.io images import notes.tar   # into the server's K3s, no registry needed
omzero modules install omz-module.json
```

It is a working module: a table of its own, two operations, a permission, a page and a notification. Replace the greetings with your own records. They are in `src/app.ts`, `src/store.ts`, `src/openapi.ts`, `omz-module.json`, `ui/omegastar-plugin.json`, `ui/src/Greetings.tsx`, the two files in `test/` and `README.md`. `bun run image` builds with buildah, so no container engine runs. `NEEDRESTART_MODE=l` keeps apt from restarting K3s, and with it the server's services, after it installs buildah. Build where the server runs, or push the image to a registry and name it in `runtime.image`. Removing the module keeps the image in K3s; `sudo k3s ctr --namespace k8s.io images rm localhost/omz-notes-service:0.1.0` deletes it.

The module id, its schema, its permissions and its `omzero` command are one per server. On a server other people also use, pick an id nobody has; `omzero modules list` shows the taken ones. `bun run build` also builds the checkout's `packages/sdk` for the page, so build one module from a checkout at a time.

### Ship a new version

The version sits in `package.json` (twice, with the `image` script's tag), in `omz-module.json` (`version` and `runtime.image`), in `ui/package.json`, `ui/omegastar-plugin.json` and `src/openapi.ts`. `bun run set-version` raises all of them at once. Then build and import the image again, and update from the manifest file:

```sh
bun run set-version 0.2.0
bun run image
rm -f notes.tar
buildah push localhost/omz-notes-service:0.2.0 docker-archive:notes.tar:localhost/omz-notes-service:0.2.0
sudo k3s ctr --namespace k8s.io images import notes.tar
omzero modules update notes ./omz-module.json
```

`update` returns once the new pod answers its health check, and the data stays.

## The manifest

```json
{
  "id": "procure",
  "name": "Procurement",
  "version": "0.1.0",
  "description": "Purchase requests, approvals and invoices.",
  "runtime": {
    "image": "ghcr.io/example/procure:0.1.0",
    "port": 3000,
    "health": "/healthz"
  },
  "api": { "prefix": "/api/v1/procure", "openapi": "/openapi.json" },
  "public_paths": ["/api/v1/procure/portal/*"],
  "ui": { "plugin": "/ui/remoteEntry.js" },
  "permissions": {
    "procure:request": "Create purchase requests",
    "procure:approve": "Approve requests and invoices"
  },
  "roles": { "member": ["procure:read", "procure:request"] },
  "database": true,
  "secrets": ["ENCRYPTION_KEY"],
  "connections": ["my-erp"],
  "events": { "webhook": "/omz/events", "types": ["person.created", "person.deactivated"] }
}
```

| Field | Required | Meaning |
|-------|----------|---------|
| `id` | yes | `^[a-z][a-z0-9_]{1,30}$`. The permission prefix, the API prefix `/api/v1/<id>` and the schema name. It may not be the id of a built-in module or one of the server's own words (`omz`, `public`, `admin`, `pg_…` and so on). |
| `name` | yes | Shown in Settings, Access and the app; 1 to 80 characters. |
| `version` | yes | Any version text; a new one in `update` redeploys the module and its UI. |
| `description` | no | One line for admins. |
| `runtime.image` | one of these two | An OCI image run on K3s, such as `ghcr.io/example/procure:0.1.0` or `localhost/procure:0.1.0` for an image imported on the server. |
| `runtime.binary` | one of these two | A single executable run by systemd: an `https://` URL, or an absolute path (or `file://` URL) on the server. A path must name a regular file, not a link, that everyone may read and run (mode 755), since the installed copy is readable by everyone; a link, a directory or a file without those modes is refused with `invalid_binary`. |
| `runtime.sha256` | no | The SHA-256 the downloaded binary must have. |
| `runtime.port` | no | The port the module would like. It gets it when it is free, otherwise another one from 17500 to 17999. It is always passed as `PORT`. |
| `runtime.health` | no | A path that answers 2xx once the module is up; `/healthz` by default. |
| `api.prefix` | no | Always `/api/v1/<id>`; you may write it down for clarity. |
| `api.openapi` | no | The path of the module's OpenAPI document (3.0 or 3.1). Without it the module has no MCP tools or CLI commands, and an update that drops it takes them away. |
| `public_paths` | no | Paths anyone may call without signing in: exact, or a prefix ending in `/*`. Each must be under the API prefix. |
| `ui.plugin` | no | The [Module Federation remote entry](plugin.md) the module serves under `/ui/`, with `omegastar-plugin.json` next to it. An update that drops it takes the page away. |
| `permissions` | no | `<id>:<name>` permissions beyond `<id>:read`, `<id>:write` and `<id>:admin`, each with what it allows. |
| `roles` | no | Permissions of this module the built-in `member` and `guest` roles get. `admin` always holds them all. |
| `database` | no | `true` gives the module a schema of its own and `DATABASE_URL`. |
| `database_driver` | no | With `database: true`: how the module's PostgreSQL driver reads `sslmode`, so `DATABASE_URL` asks for TLS in its words. `node-postgres` (the default, for `pg`) or `libpq` (libpq itself and the drivers that read it the same way: Bun's SQL, sqlx, pgx, psycopg, JDBC, Prisma). See [Database TLS](#database-tls). |
| `secrets` | no | Environment variables the server generates once (64 hex characters) and keeps encrypted, such as encryption keys; `services.secret_set` replaces one, and `services.secret_unset` forgets that value so the module starts again with a newly generated one. Upper case; not `PORT`, `HOST`, `DATABASE_URL`, `DATABASE_CA`, `PATH` or `OMZ_…`. |
| `connections` | no | The [connections](../modules/connections.md) the module uses, for admins to read. |
| `events.webhook` | no | A path the server posts events to; see [Events](#events). |
| `events.types` | no | Which events; all of them when left out. |

Unknown fields are refused, so a typo shows up at install instead of being ignored.

## Install and manage it

```sh
omzero modules install ./omz-module.json          # a manifest file
omzero modules install https://example.com/procure/omz-module.json
omzero modules install ghcr.io/example/procure:0.1.0   # an image with /omz-module.json inside
omzero modules install procure                    # an add-on from omzero services catalog
omzero modules list
omzero modules logs procure --lines 100
omzero modules disable procure                    # stops it; its routes answer 404 module_disabled
omzero modules enable procure
omzero modules update procure                     # installed from a URL, an image or the catalog: reads the manifest there again
omzero modules update procure ./omz-module.json   # installed from a file: send the new manifest
omzero modules secret procure ENCRYPTION_KEY < key.txt   # sets a declared secret and restarts the module
omzero modules remove procure                     # keeps its schema, role password, secrets and permission grants
omzero modules remove procure --purge             # also drops its schema, role, secrets, state directory and permissions
```

The same operations are `services.list`, `services.catalog`, `services.get`, `services.install`, `services.update`, `services.set_enabled`, `services.secret_set`, `services.secret_unset`, `services.remove` and `services.logs` in the API, MCP and `omzero services …`. `services.backup` writes a backup of a module's data under the server's data directory, `services.backups_list` lists the backups kept there, `services.backup_delete` deletes one and `services.restore` puts one back.

The module stops while its data is restored. Then a module that is on starts again with its status from a health check, and one that is off stays off.

Installing, updating, switching and removing need the `services:admin` permission, which admins hold. Admins can also install and remove modules under **Settings → Modules**, where a service module has the same switch as a built-in one. The same page lists the add-ons of `services.catalog` that are not installed yet, each with an Install button, and the backups kept on the server, each with a Delete button.

A removal takes the module's permissions out of **Access**, but keeps them in Keycloak with everyone who holds them: people, groups and custom roles. Installing the module again brings the permissions back with those grants. A purge deletes the permissions, and with them every grant.

A purge also works after a removal without purge. `omzero modules remove procure --purge` (`DELETE /api/v1/services/procure?purge=true`) then deletes what that removal kept. That is the schema with its rows, the database role, the secrets, the permissions, the module's account and its state directory. It answers as the purge of an installed module does, and `omzero modules remove <id>` names this command on standard error after every removal without purge. When nothing of the id is left, it answers 404 `not_found`. The ids of built-in modules are never purged this way.

Every install, update, switch and removal lands in the audit log, on the target `module:<id>`, as `modules.install`, `modules.update`, `modules.enable`, `modules.disable`, `modules.remove` or `modules.purge` (a removal with the data). Each entry names who acted, the module's version (`null` for the purge of a module removed before) and the outcome: `ok`, or `failed` with the error code. Switching a built-in module is recorded the same way, with the server's version.

Setting or unsetting a secret is recorded as `services.secret_set` or `services.secret_unset` on `services:<id>`, with the secret's name and never its value. `omzero audit list` filters by module, actor, action and time, not by target. To see one module's entries, use `omzero --json audit list --module modules | jq '.items[] | select(.target == "module:notes")'`.

An add-on from the catalog follows the image the server's catalog pins. As the server starts, it updates the add-on when the pin is a newer version, never to an older one. The audit log records that update as `modules.update` with `actor_kind` `system`. It runs on its own, so a slow pull delays no other module's health checks or events.

Installing runs these steps and stops at the first failure, which `services.get` then shows as `status: failed` with the reason in `detail`:

1. Check the manifest.
2. Pick a port, create the schema and role, and generate the secrets.
3. Register the permissions and role defaults in Keycloak, and create the module's own account and token.
4. Pull the image or download the binary, write the environment file and start the module.
5. Wait up to 90 seconds for `runtime.health` to answer 2xx.
6. Read the OpenAPI document and the UI's `omegastar-plugin.json`. What was left out of the document is listed in `detail`.

An update or a secret change made while the module is off is saved for later. Turning the module on then runs steps 3 to 6, as `update` does. Turned on with nothing new, it only starts again.

Changes of one module run one at a time. An install, update, enable, secret change, removal or restore waits for the change before it to end. Turning a module off never waits, so it stops a module whose install hangs.

Every step runs again safely, so `update` fixes a failed install. A change runs to the end even when the caller hangs up, so a dropped connection never leaves a module half installed. If the server itself stops during a change, the module shows `status: failed` once the server is back. Its `detail` says to run `omzero modules update <id>` or to remove it. A module turned off meanwhile is stopped. The server checks each enabled module's health every 30 seconds; a module that stops answering shows `status: unhealthy` until it answers again.

The host module `services` has a switch too, under **Settings → Modules** or `PATCH /api/modules/services`. While it is off, service modules get no health checks, no events and no add-on moves. A module whose stored row this release cannot read, such as one another release wrote, is left out of that work with one warning in the server log. The others go on.

## What the module gets

### Environment

| Variable | Value |
|----------|-------|
| `PORT` | The port to listen on, on `HOST`. |
| `HOST` | `127.0.0.1`, or `0.0.0.0` in a K3s pod. The module is only reachable through the server. |
| `OMZ_URL` | `http://127.0.0.1:7480`, the server for calls from the module. In a K3s pod it is `http://host.containers.internal:7480`. The port is the server's `[services] internal_port`. |
| `OMZ_MODULE_ID` | The module id. |
| `OMZ_MODULE_TOKEN` | The module's own API key; see [Calling the server](#calling-the-server). |
| `OMZ_JWKS_URL` | `$OMZ_URL/.well-known/jwks.json`, the key set that verifies `X-Omz-Actor`. |
| `OMZ_PUBLIC_URL` | The URL people reach the server at, for links in mail and the like. |
| `OMZ_UI_BASE` | `/modules/<id>/ui/`, where the app loads the module's UI files. |
| `DATABASE_URL` | With `database: true`: the server's database as the module's role, whose `search_path` is the module's schema, with the server's own TLS ([Database TLS](#database-tls)). None of the server's other URL parameters stay. |
| `DATABASE_CA` | With `database: true`, when the server checks the database's certificate against a root certificate of its own: that certificate, in PEM. Only in a K3s pod, since a unit's environment file cannot hold a line break. |
| `DATABASE_CA_FILE` | In a systemd unit, in the same case: the file the server writes that certificate to, `/usr/local/lib/omz-services/<id>/database-ca.pem`. |
| `OMZ_DB_SCHEMA` | With `database: true`: the schema name, the same as the id. |
| each of `secrets` | Its generated value. |

The role owns its schema and can reach nothing else: not the server's tables, not other modules' schemas. When the server's database user has neither `CREATEROLE` nor superuser, the module gets the server's own credentials with `options=-c search_path=<id>` instead, and `services.get` shows `db_role: null`.

### Database TLS

`DATABASE_URL` connects the way the server's own `[database] url` does, the same as the server's engines. `database_driver` says how to write that for the module's driver:

| The server's connection | `node-postgres` (default) | `libpq` |
|-------------------------|---------------------------|---------|
| no TLS (`sslmode=disable`, or `prefer` to a PostgreSQL without TLS) | `sslmode=disable` | `sslmode=disable` |
| TLS, certificate not checked (`prefer` or `require`) | `sslmode=no-verify` | `sslmode=require` |
| `verify-ca`, or `require`, with a root certificate | `uselibpqcompat=true&sslmode=verify-ca&sslrootcert=<file>` | `sslmode=verify-ca&sslrootcert=<file>` |
| `verify-full` with a root certificate | `sslmode=verify-full&sslrootcert=<file>` | `sslmode=verify-full&sslrootcert=<file>` |
| `verify-ca` or `verify-full` against the system's roots | `sslmode=verify-full` | `sslmode=verify-ca` or `sslmode=verify-full` |

node-postgres reads `require` as `verify-full`, and libpq refuses `no-verify`, so a module on the wrong setting cannot connect over TLS. With a root certificate, `<file>` in a K3s pod is `/tmp/omz-<id>-database-ca.pem`: the module writes `DATABASE_CA` there before it connects. In a systemd unit `<file>` is `DATABASE_CA_FILE`, which the server writes before it starts the unit.

### Runtime

An image runs as a Deployment `omz-svc-<id>` in the server's [K3s](../k3s.md#service-modules) namespace. The server runs it through the same runtime layer as its bundled services and the Tasks engine. The pod reaches the server at `http://host.containers.internal:7480`. A binary is downloaded to `/usr/local/lib/omz-services/<id>/` and runs as the systemd unit `omz-svc-<id>.service` with a dynamic user, a state directory `/var/lib/omz-svc-<id>` as its working directory, and `Restart=always`. A removal keeps that directory (systemd keeps it at `/var/lib/private/omz-svc-<id>`); a purge deletes it. Logs go to the pod's log or the journal, and `omzero modules logs` reads both.

Exit when you get `SIGTERM`. An image's entrypoint is process 1 in its pod, and process 1 has no default handler. A program that ignores the signal keeps every update, disable and removal waiting 30 seconds for the kill. In Bun: `process.on("SIGTERM", () => server.stop().finally(() => process.exit(0)))`.

## Requests through the server

The server forwards `/api/v1/<id>/*` to the module unchanged, path and query included, and `/modules/<id>/ui/*` to the module's `/ui/*`. Everything else under `/api/` that no module serves answers `404`.

| Header | What the module sees |
|--------|-----------------------|
| `X-Omz-Actor` | The signed caller (below). Missing only on public paths called without signing in, and on UI files. |
| `X-Request-Id` | The caller's, or a new one; the response carries it back. |
| `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto` | The client's address, the host it called and `https`. |
| `Authorization` | Never. The caller's API key or session stays with the server. |
| `Cookie` | The caller's cookies without the server's session cookie. |

Callers who are not signed in get `401` from the server for anything outside `public_paths`. Streams pass through as they are written, so server-sent events work, and WebSocket upgrades are tunneled. A disabled module answers `404 module_disabled` to everyone.

### The actor token

`X-Omz-Actor` is a JWT signed with the server's Ed25519 key (`alg: EdDSA`, a `kid` in the header). It is valid for 60 seconds and only for this module.

```json
{
  "iss": "omegastar-zero",
  "aud": "procure",
  "sub": "0193b0c4-5f1e-7c2a-9d3b-2f6a8e4c1d07",
  "email": "ada@example.com",
  "name": "Ada Example",
  "permissions": ["procure:read", "procure:request"],
  "actor_type": "user",
  "key_id": "0193b0c4-…",
  "iat": 1765360200,
  "exp": 1765360260,
  "jti": "0193b0c4-…"
}
```

- `sub` is the person's id, the same id People, Access and Notifications use.
- `permissions` are this module's permissions only. An admin and a holder of `<id>:admin` get all of them; `<id>:write` brings `<id>:read`.
- `actor_type` is `user` for the app, `api_key` for a personal API key (with `key_id`), `agent` for an MCP tool call, and `system` for [events](#events), whose `sub` is all zeros.

Check the signature against `GET /.well-known/jwks.json` (also at `OMZ_JWKS_URL`), check `aud` is your id and `exp` has not passed, then trust the claims. The key stays the same for the life of the install, so cache the key set and fetch it again only for an unknown `kid`.

## Calling the server

`OMZ_MODULE_TOKEN` is an API key of the module's own account, `<id>@service.invalid`. Send it as `Authorization: Bearer …` to `OMZ_URL`. It holds:

| Scope | For |
|-------|-----|
| `<id>:admin`, `<id>:write`, `<id>:read` | Its own operations, called back through the server. |
| `people:read` | `GET /api/v1/people`, `GET /api/v1/people/{id}`. |
| `notify:send` | `POST /api/v1/notify/send`. |
| `chat:read`, `chat:write` | Chat as the module's own chat account. |
| `connections:read` | `POST /api/v1/connections/requests` to ask for a connection, then calls through the ones it was granted ([Outside credentials](#outside-credentials)). |

It acts as the module, never as a person. To act for the caller, check the caller's permissions from `X-Omz-Actor` first and then act as the module.

The key stays the same across updates. A key that was revoked, or lacks a scope above, is replaced: an older server may have made it. The next install, update or enable then makes a new key, revokes the old one and restarts the module with it. Read `OMZ_MODULE_TOKEN` at start and do not keep it elsewhere.

### Notifications

```sh
curl -H "Authorization: Bearer $OMZ_MODULE_TOKEN" -H 'Content-Type: application/json' "$OMZ_URL/api/v1/notify/send" \
  --data '{"to": ["<person id>"], "title": "Ada approved your request", "body": "PR-1042, 3 laptops",
           "url": "/p/plugin:service.procure/requests", "actor": "<Ada id>", "data": {"request": "PR-1042"}}'
```

`to` takes up to 100 person ids. Each person gets an inbox entry of kind `module` and a push to their phones unless they turned off **Service modules** in their notification settings. `url` is the app path a tap opens. The answer lists the inbox entries written.

### Outside credentials

A module never stores another system's credentials. Admins add the system under [Connections](../modules/connections.md), and the module calls it through `POST /api/v1/connections/<slug>/proxy-call` once someone approved its access. The server adds the credential on the way out.

## Events

With `events` in the manifest, the server posts each matching event to the webhook, in order, at least once. A `2xx` answer moves on; anything else is tried again five seconds later. A module only gets events from the time it subscribed.

Each post may take up to 10 seconds. An event the webhook does not take holds back that module's later events, never another module's. The server log warns once when a webhook stops taking events and notes when it takes them again.

```json
{"id": "0193b0c4-…", "type": "person.created", "at": "2026-12-10T09:30:00Z",
 "person_id": "0193b0c4-…", "data": {"email": "mara@example.com"}}
```

`data` is what the change recorded: the email for a new person, the changed `fields` for an update. Fetch the person with the module token for the rest.

| Type | When |
|------|------|
| `person.created`, `person.updated`, `person.deactivated` | Someone was added to People, changed (including a new primary email, with `data.fields` `["email"]`) or switched off. |
| `person.deleted` | Someone was deleted for good. `data` is `null`; the person can no longer be fetched, so drop or anonymize what the module keeps for `person_id`. |
| `group.member_added`, `group.member_removed` | Someone joined or left a group; the event also has `group_id`. |

The request carries an `X-Omz-Actor` token with `actor_type: "system"`, so the module can tell it came from the server.

## The UI

With `ui.plugin`, the module serves a [Module Federation remote](plugin.md) under `/ui/` and `omegastar-plugin.json` next to its entry. The server registers it as the plugin `service.<id>` (with `-` for `_`), reaching everyone who holds `<id>:read`, and loads its entry from `/modules/<id>/ui/`. Its pages live at `/p/plugin:service.<id>/<page>`. Each space the plugin contributes shows as its own collapsible group in the sidebar unless the space says `"group": false` ([sidebar groups](plugin.md#sidebar-groups)). Name the space after the module, as in `"id": "procure"`, so layouts that place the module's id place its group.

The plugin calls the module through the SDK's `coreRequest("GET", "/<id>/…")`, which goes out as the signed-in person. For buttons and layout it may use the app's UI kit classes that [plugin.md](plugin.md#4-the-page) lists, such as `ui-btn ui-btn--ghost`.

## The TypeScript SDK

`@omegastar-zero/service-sdk` does the checks above for Node.js and Bun services:

```ts
import { Hono } from "hono";
import { type OmzVariables, omz, omzHono } from "@omegastar-zero/service-sdk";

const app = new Hono<{ Variables: OmzVariables }>();
app.use("/api/v1/procure/*", omzHono());
app.post("/api/v1/procure/requests/:id/approve", omzHono({ require: "procure:approve" }), async (c) => {
  const actor = c.get("actor")!;
  await omz().notify.send({ to: [requester], title: `${actor.name} approved your request`, url: "/p/plugin:service.procure/requests" });
  return c.json({ ok: true });
});
```

| Export | Does |
|--------|------|
| `verifyActor(request \| headers \| token)` | The actor (`id`, `email`, `name`, `permissions`, `type`, `keyId`, `module`), or `null`. Caches the key set from `OMZ_JWKS_URL` and checks `aud` against `OMZ_MODULE_ID`. |
| `verifyToken(token)` | The claims, or an error saying why they are not valid. |
| `hasPermission(actor, permission)` | With `<id>:admin` holding everything and `write` holding `read`. |
| `omzHono(options)`, `omzExpress(options)` | Middleware: `401` and `403` like the server, `require` for permissions, `optional` for public paths. Hono gets `c.get("actor")`, Express `req.omzActor` and `res.locals.actor`. |
| `omz()` | The module's client: `people.get`, `people.list`, `notify.send`, `chat.send`, `connections.request`, `connections.proxy`, and `request(method, path, body)`. Errors are `OmzError` with `status`, `code`, `message` and `hint`. |
| `createTestIssuer(id)` from `@omegastar-zero/service-sdk/testing` | A local key that mints actor tokens for tests: `mint(claims)`, `headers(claims)`, `install()`. |

Other languages need an EdDSA JWT library and an HTTP client; the contract above is all there is.

## Bring your existing app

These steps take an app that already runs on its own, with its own sign-in, users and database, and make it a service module. Nothing in its domain code has to change.

1. Pick the id, and move the app's API under `/api/v1/<id>/` if it is not there yet. Most frameworks mount a whole router under a prefix in one line.
2. Read `PORT` and `HOST`, and answer `GET /healthz` with 200.
3. Write `omz-module.json`, starting from the example above: `runtime`, `api.openapi`, `database: true` if it keeps data, `secrets` for keys it generates today, and the `permissions` it checks.
4. Build an image with `/omz-module.json` at its root, or a single executable (`bun build --compile`, `deno compile`, Go, Rust), and point `runtime` at it.
5. Replace the app's session or token middleware with the actor check, and keep the rest.
6. Run `omzero modules install`, check that `omzero modules get <id>` says `running`, and open its page.

## Porting an existing app

### Auth

Delete the login pages, password storage, session cookies, password reset and SSO setup. The server signs people in, with passwords, Google or whatever Keycloak is set up for, and every request reaches the module with `X-Omz-Actor`. Replace the middleware that loaded the session with `verifyActor`, and map its result to the user object the app already passes around. Keep `public_paths` for links people open without an account, such as a vendor portal or an approval link sent by mail; the module checks its own tokens on those.

### Users

The people are the server's. Use `sub` from the token wherever the app stored its own user id. Fetch names and emails from `GET /api/v1/people/{id}` with the module token instead of a users table. Per-user data, such as preferences or a vendor record linked to a person, stays in your schema, keyed by the person's id. Subscribe to `person.deactivated` to close what a leaver still owns.

### Roles

Turn each role or capability check into a permission in `permissions`, named `<id>:<what>`: `procure:approve` instead of `role === "approver"`. Put the defaults every member should have under `roles.member`. Admins then grant the rest under **Access**, to people, groups or custom roles, and the token carries the result. A permission is also a role of the same name, so the CLI grants it as `omzero access user roles set <person id> --data '{"roles": ["member", "procure:approve"]}'`. `set` replaces the person's roles, so name the ones they keep. The app checks `hasPermission(actor, "procure:approve")` where it checked the role. Data rules that depend on the record (only the requester may edit a draft) stay in the app, keyed by `sub`.

### Database

Set `database: true` and use `DATABASE_URL`; its role's `search_path` is your schema, so unqualified table names land there. Run your migrations at start-up as you do today: Drizzle, Prisma, Knex, Flyway and plain SQL all work, since the role owns the schema. Point your existing data at it with `pg_dump --schema=<old schema>` and `pg_restore` into the new schema, or a one-off migration script. Encryption keys the app generated go into `secrets` so the server keeps them. To keep the old value, set it once before you move the data: `omzero modules secret procure ENCRYPTION_KEY < old-key.txt` stores it encrypted and restarts the module with it.

### UI

There are two options, and they mix. You can keep your pages as they are and link to them. Or move them into a [plugin](plugin.md) that the server shows inside the app. For that, build the screens as a Module Federation remote, serve it from `/ui/`, and call your API through the SDK's `coreRequest`, which signs requests as the person. Shared components, theme variables and toasts come from the app, so the module looks like the rest of it.

### MCP and CLI

Describe your API in OpenAPI and set `api.openapi`. Give each operation an `operationId` of `<id>.<name>`, such as `procure.requests_list`, a one-line `summary` and typed schemas. The server keeps only those operations, renames their schemas to `<id>.<Name>`, and merges them into `/api/openapi.json`. Agents then see the MCP tools `procure_requests_list` and so on, and people get `omzero procure requests list` (`requests-list` works too). Both act as the caller, with the caller's permissions.

Hono, Express, Fastify, NestJS, FastAPI and most others can generate the document from the routes. A tool takes the path and query parameters as arguments by name, and the request body under `body`: `{"body": {"title": "…"}}`.

### Notifications

Replace the app's own mail or push with `POST /api/v1/notify/send`. People then get the message in the app's inbox, on their phones and in one place to mute it. If the app must still send mail, keep that for people outside the organization only.

### Outside credentials

Move API keys for other systems (banks, ERPs, card issuers) out of the app's configuration into [Connections](../modules/connections.md). The module requests access once, an approver grants it, and the module calls the system through the connection proxy. The credential never reaches the module, and every call is logged.

## Limits

- One instance per module on the server's own machine; the server does not scale modules out.
- A module's own routes outside `/api/v1/<id>/` and `/ui/` are not reachable from outside.
- The server's database user needs `CREATEROLE` for the module's own role; without it the module shares the server's credentials.
