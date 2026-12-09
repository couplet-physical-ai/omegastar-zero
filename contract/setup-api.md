# Server HTTP API: setup, health and conventions

The server speaks JSON over HTTPS, on port `7443` unless configured otherwise.

## Conventions

- Errors use one shape, described in [errors.md](errors.md).
- Lists take `?limit=` and `?cursor=` and answer `{"items": […], "next_cursor": "…"}`. The `limit` defaults to 50 and is capped at 200, and a `next_cursor` of `null` marks the last page. Pass cursors back unchanged.
- Ids are version 7 UUIDs, so they sort by creation time.

## Authentication

Every request may carry one of:

| Credential | Used by |
|------------|---------|
| Cookie `omz_session` | The app, after signing in. |
| `Authorization: Bearer omz_…` | API keys, for the CLI, agents and scripts. |
| `Authorization: Setup <token>` | Setup endpoints, until setup completes. |

A request without credentials is anonymous. Credentials that do not check out get `401 unauthorized`.

## Health

`GET /healthz` needs no credentials and answers:

```json
{"ok": true, "version": "0.1.0", "mode": "setup"}
```

`mode` is `setup` until the first admin exists, then `ready`.

## Setup

These endpoints exist in setup mode and require `Authorization: Setup <token>`.

### `GET /api/setup/state`

```json
{
  "phase": "services",
  "steps": [
    {"id": "images", "label": "Download service images", "status": "running", "progress": 40, "detail": "keycloak 2 of 3 layers"}
  ],
  "needs": "database",
  "done": false
}
```

- `steps[].status` is one of `pending`, `running`, `done` or `failed`.
- `steps[].progress` runs from 0 to 100.
- `needs` names the input the server waits for: `database`, `domain`, `sso`, `admin`, or `null` when it waits for nothing.
- `done` turns `true` once setup has finished.

### `GET /api/setup/events`

A server-sent event stream. Each event carries the same object as `GET /api/setup/state`, sent whenever it changes.

### `POST /api/setup/database`

Body `{"url": "postgres://user:password@host:5432/db"}`. The server checks the connection, creates its schemas and runs migrations. The services then start on that database.

### `POST /api/setup/domain`

Body `{"domain": "work.example.com"}`, or `{"domain": null}` to keep using the address and the pinned certificate. A domain turns on certificates from a public CA, which Google sign-in requires.

### `POST /api/setup/sso`

Body `{"google": {"client_id": "…", "client_secret": "…"}}`, or `{"google": null}` to skip single sign-on for now.

### `POST /api/setup/admin`

Body `{"name": "Ada Example", "email": "ada@example.com", "password": "…"}`. Creates the first admin and completes setup. The answer is `{"api_key": "omz_live_…", "session": "…"}`.

### `POST /api/setup/retry`

Body `{"step": "<step id>"}`. Runs a failed step again.

## Modules

- `GET /api/modules` lists every module as `{"items": [{"id", "name", "enabled"}], "next_cursor": null}`.
- `PATCH /api/modules/<id>` with `{"enabled": true}` or `{"enabled": false}` turns a module on or off. It needs the `admin` role. The routes of a disabled module answer `404 module_disabled`.
