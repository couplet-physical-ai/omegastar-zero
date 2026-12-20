# Modules

A module is one part of the system: a set of server operations under its own path, the tables it owns in the `omz` schema, and usually a page in the app. Every module has an id, which is also the prefix of its permissions.

| Module | Id | Path prefix | On by default |
|--------|----|-------------|---------------|
| [People](people.md) | `people` | `/api/v1/people` | Yes |
| [Connections](connections.md) | `connections` | `/api/v1/connections` | Yes |
| [Access](access.md) | `access` | `/api/v1/access`, `/api/auth`, `/api/keys`, `/api/me` | Yes |
| [Passwords](passwords.md) | `passwords` | `/api/v1/passwords`, `/vault/*` | Yes |
| [Chat](chat.md) | `chat` | `/api/v1/chat-*`, `/api/v1/chat/*` | Yes |
| [Meetings](meet.md) | `meet` | `/api/v1/meet`, `/meet/<room>` | Yes, once the server has a domain |
| [Docs](docs.md) | `docs` | `/api/v1/docs` | No |
| [Tasks](tasks.md) | `tasks` | `/api/v1/tasks` | No |
| [Notifications](notifications.md) | `notify` | `/api/v1/notify` | Yes |
| [ERP](erp.md) | `erp` | `/api/v1/erp` | Yes, installed by an admin |
| [Sign](sign.md) | `sign` | `/api/v1/sign` | Yes, installed by an admin |
| [Drive](drive.md) | `drive` | `/api/v1/drive`, `/drive/s/<token>` | Yes, installed by an admin |
| [Expenses](expenses.md) | `expenses` | `/api/v1/expenses` | Yes |
| [CRM](crm.md) | `crm` | `/api/v1/crm` | Yes, installed by an admin |
| [Proxmox](proxmox.md) | `proxmox` | `/api/v1/proxmox` | No |
| [Builder](builder.md) | `platform` | `/api/v1/platform`, `/api/v1/x/<slug>` | Yes |
| [Sidebar](sidebar.md) | `ui` | `/api/v1/ui/sidebar` | Yes, always on |
| [Audit log](audit.md) | `audit` | `/api/v1/audit` | Yes |
| MCP | `mcp` | `/mcp` | Yes |

## Turning modules on and off

Admins turn modules on and off under **Settings → Modules**, or with the API:

```sh
omzero api GET /api/modules
omzero api PATCH /api/modules/docs --data '{"enabled": true}'
```

The routes of a disabled module answer `404 module_disabled`, its operations leave `/api/openapi.json`, and its tools leave MCP. Its data stays in the database, so turning it back on restores everything.

## Permissions

Each module has three permissions, `<id>:read`, `<id>:write` and `<id>:admin`. Admin includes write, and write includes read. A module may add its own, such as `drive:share_public` for Drive's public links. They are realm roles in Keycloak, so they can be granted to a person directly, through a custom role, or through a group.

The built-in roles are:

| Role | Holds |
|------|-------|
| `admin` | Every permission of every module, including ones added later. |
| `member` | `people:read`, `chat:read`, `chat:write`, `meet:read`, `meet:write`, `passwords:read`, `passwords:write`, `docs:read`, `docs:write`, `connections:read`, `notify:read`, `notify:write`, `expenses:read`, `expenses:write`. |
| `guest` | `people:read`, `chat:read`, `chat:write`, `notify:read`, `notify:write`. |

Admins can create custom roles from any set of permissions in [Access](access.md). API keys carry scopes, which are a subset of their owner's roles. `omzero api GET /api/me` shows the roles and effective permissions of the caller.
