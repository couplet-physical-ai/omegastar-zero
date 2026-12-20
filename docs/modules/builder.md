# Builder

The Builder is the platform module (id `platform`). It is where admins extend the system without writing server code. It has three tabs.

![Records of a config API](../assets/screens/builder-records.png)

## APIs

A **config API** is a record type that you define as JSON: a title, typed fields and rules. Saving it creates a table `omz.x_<slug>` and a full REST API at `/api/v1/x/<slug>`, with list, get, create, update, delete, query and batch. The API appears in `/api/openapi.json`, so it is an MCP tool and a CLI command at once.

The editor shows the generated TypeScript types and OpenAPI, and before saving a change it shows the table changes it will make. Every save is a revision. See [Config API](../build/config-api.md) for the spec format.

The records view lists, filters, sorts, edits and deletes records of any config API.

## Layout and pages

The app's navigation is a layout: spaces in the sidebar, nav entries in each space, and pages. Admins edit the base layout and **overlays** that apply to an audience (everyone, listed people or roles). Each person can also keep their own overlay. A no-code page is a stack of sections, such as a table or form bound to a config API. People see a table or detail section only with `x.<api>:read`, and a form only with `x.<api>:write`. A page left with no sections is left out of their sidebar, with the nav entries that lead to it.

## Plugins

A **plugin** is a frontend bundle built with Module Federation. Register it with an id, then upload a built `.zip` or `.tar.gz`, or give the URL of its remote entry. The plugin's manifest can add spaces, pages and nav entries to the layout of the people it reaches. An admin turns a plugin on, picks its audience (everyone, or people by email, roles or groups) and its current version. See [Frontend plugin](../build/plugin.md).

![A plugin page](../assets/screens/plugin-page.png)

## Settings

| Key | Default | Meaning |
|-----|---------|---------|
| `workspace.name` | `Omegastar Zero` | The name the app shows. |
| `layout.home` | empty | The layout address the app opens first, such as `page:home`. |
| `apis.max_batch_ops` | `100` | The most ops one `_batch` request may hold. |
| `plugins.url_hosts` | `[]` | Hosts a plugin's remote URL may point at; any host when empty. |
| `plugins.max_bundle_mb` | `20` | The largest plugin upload, in MiB. |

```sh
omzero api PUT /api/v1/platform/settings/workspace.name --data '{"value": "Example Works"}'
```

## Permissions

| Permission | Allows |
|------------|--------|
| `platform:read` | Read config API specs, revisions, layouts and settings. |
| `platform:write` | Create, change and archive config APIs. |
| `platform:admin` | Purge config APIs, change the base layout and overlays, manage plugins and settings. |
| `x.<slug>:read` | Read records of the config API `<slug>`. |
| `x.<slug>:write` | Write records of the config API `<slug>`. |

Admins hold every permission, including the `x.<slug>` ones. The Builder page is shown to admins only.
