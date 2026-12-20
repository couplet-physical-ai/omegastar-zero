# Omegastar Zero

Omegastar Zero is a self-hosted work operating system that agents can use as fully as people do. One Rust daemon runs on a Linux VM and keeps all of its data in a PostgreSQL database that you own. People work in the desktop app or in a browser. Agents use the `omzero` CLI or the built-in MCP server, and both reach every operation the app can.

It starts as a blank slate with a directory of people, sign-in and roles, a password vault, team chat and a broker for access to outside services. The builder lets you define your own records, APIs and pages without code. Every module can be turned off.

![The People directory](assets/screens/people-directory.png)

## What you get

| Module | What it does |
|--------|--------------|
| [People](modules/people.md) | Directory of people, teams, departments and the org chart. |
| [Connections](modules/connections.md) | A catalogue of outside services. People request access, approvers grant it, and calls go through a proxy that adds the stored credential. |
| [Access](modules/access.md) | Sign-in, sessions, API keys, roles and groups, backed by Keycloak. |
| [Passwords](modules/passwords.md) | A team password vault, backed by Vaultwarden. Items are encrypted in the app. |
| [Chat](modules/chat.md) | Channels, threads and direct messages, backed by Zulip. |
| [Docs](modules/docs.md) | Spaces of pages with revisions, comments, templates and search. Off by default. |
| [Builder](modules/builder.md) | Your own record types with generated APIs, the app's layout, and plugins. |

Keycloak, Vaultwarden and Zulip run as containers next to the daemon. Each keeps most of its data in its own schema of your database. A full backup also needs `/etc/omegastar-zero`, `/var/lib/omegastar-zero`, the Vaultwarden data and the chat uploads; see [Architecture](architecture.md).

## Built for agents

Every server operation is described in one OpenAPI document at `/api/openapi.json`. The MCP server turns each operation into a tool, and the CLI turns each into a command. A module that documents its operations is usable by agents the day it ships, with no extra work.

```sh
omzero people list --q ada
omzero x assets create --data '{"name": "Laptop 14", "status": "in_use"}'
omzero api GET /api/modules
```

See [CLI](agents/cli.md) and [MCP](agents/mcp.md).

## A look around

These screens are from the web app in a browser; the desktop app shows the same pages in its own window.

![Org chart](assets/screens/people-org-chart.png)

![Connections catalogue](assets/screens/connections.png)

![Roles and permissions in Access](assets/screens/access-roles.png)

![The Passwords vault](assets/screens/passwords.png)

![A chat channel](assets/screens/chat.png)

![A Docs page](assets/screens/docs-page.png)

![Records of a config API in the Builder](assets/screens/builder-records.png)

## Where to go next

- [Install](install.md) the server on a VM and pair the app.
- Read about the [modules](modules/index.md) and their permissions.
- [Build a module](build/index.md): a config API with no code, a frontend plugin, a server module in TypeScript, or a service module in any language.
- Look at the [architecture](architecture.md) to see how the pieces fit.
