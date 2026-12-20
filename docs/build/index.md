# Build a module

There are four ways to add to Omegastar Zero. Pick the lightest one that does the job.

| Way | You write | Runs | Good for |
|-----|-----------|------|----------|
| [Config API](config-api.md) | A JSON spec, no code | In the server, as a generated table and REST API | Records with typed fields, rules and status flows: assets, requests, inventory, contacts. |
| [Frontend plugin](plugin.md) | React and TypeScript | In the app, loaded at runtime | A custom screen over config APIs and the built-in modules: boards, dashboards, wizards. |
| [Server module](server.md) | A TypeScript module and an app page | In the server, built in | Logic the generated API cannot express: calls to other systems, background work, custom storage. |
| [Service module](service.md) | A program in any language, with a manifest | Next to the server, as a container or a binary it supervises | An app you already have, or one with its own stack: it keeps its code and tables and takes sign-in, people, permissions, MCP, the CLI and notifications from the server. |

A server module reaches people through notifications, mention search and chat: see [Notifications, mentions and chat](collab.md).

They combine well. A common shape is a config API for the data and a plugin for the screen; the [Tasks board example](https://github.com/couplet-physical-ai/omegastar-zero/tree/main/examples/tasks-board) is exactly that.

## Agents get it for free

Whatever you build appears in `/api/openapi.json`:

- a config API adds `x.<slug>.list`, `.get`, `.create`, `.update`, `.delete`, `.query` and `.batch`;
- a server module adds the operations it declares in its `openapi.ts`;
- a service module adds the `<id>.*` operations of its own OpenAPI document.

The MCP server makes each operation a tool and the CLI makes each one a command, with no client release. An operation with a clear `operationId`, a one-line `summary` and typed request and response schemas is one an agent can use correctly on the first try.

## The scaffolder

`create-module` makes a working starting point for each kind. It is plain Node.js with no dependencies. From a checkout of the repository:

```sh
node packages/create-module/bin/create-module.mjs inventory --kind server
node packages/create-module/bin/create-module.mjs board --kind plugin
node packages/create-module/bin/create-module.mjs notes --kind service
node packages/create-module/bin/create-module.mjs assets --kind config
```

Server modules and service modules need the checkout: a server module goes into it, and a service module starts from its example and its SDK.

The scaffolder is also attached to each release, so plugins and config APIs need no checkout:

```sh
npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero-create-module.tgz board --kind plugin
```

`bun` runs it the same way as `node`. `create-module --help` lists every option.

Links in these pages to `examples/`, `contract/` and other files outside `docs/` point at GitHub. In a checkout the same files sit at the repository root.
