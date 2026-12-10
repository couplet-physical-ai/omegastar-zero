# API reference

The server speaks JSON over HTTPS on port 7443, and on 443 too once it has a domain. The app, the CLI and MCP all use this one API, so anything they do, a script can do.

## The API description

`GET /api/openapi.json` returns an OpenAPI 3.1 document of every operation the server serves right now: the operations of every enabled module, plus the generated operations of every config API. Disabled modules and archived config APIs are left out.

```sh
omzero api GET /api/openapi.json --json > openapi.json
```

or with curl, for a server with a domain:

```sh
curl -s https://work.example.com/api/openapi.json > openapi.json
```

A server without a domain answers with its self-signed certificate. `omzero` pins it from the profile; for a quick look with curl, `-k` skips the check, which you should only do on a network you trust.

Each config API also has its own description and TypeScript types:

```sh
omzero api GET /api/v1/platform/apis/assets/openapi.json
omzero api GET /api/v1/platform/apis/assets/types.ts
```

Every operation has an `operationId` of the form `<module>.<verb>` and a one-line `summary`. The [Operations](operations.md) page lists those of the built-in modules.

## Authentication

Each request may carry one credential:

| Credential | Header | Used by |
|------------|--------|---------|
| Session | Cookie `omz_session=…`, or `Authorization: Bearer omz_s_…` | The web app sets the cookie when you sign in; the desktop app sends the bearer form. |
| API key | `Authorization: Bearer omz_k_…` | The CLI, agents, MCP clients and scripts. |
| Setup token | `Authorization: Setup <token>` | Setup endpoints, until setup completes. |

```sh
curl -H "Authorization: Bearer $OMZ_API_KEY" https://work.example.com/api/me
```

A request without credentials is anonymous; most operations then answer `401 unauthorized`. Credentials that do not check out also get `401`. A caller who is known but lacks a permission gets `403 forbidden`, and the message names the permission.

Make API keys under **Settings → API keys**, with `omzero keys create`, or with `POST /api/keys`. A key acts as its owner, limited to its scopes.

## Errors

Every failure has a matching HTTP status and one body shape:

```json
{"error": {"code": "not_found", "message": "person not found", "hint": "Check the id or path."}}
```

- `code` is a stable snake_case identifier. Match on it in programs.
- `message` is for people and may change between releases.
- `hint` says what to do next.

| Status | Code | When |
|--------|------|------|
| 400 | `invalid_cursor` | The `cursor` was not made by the server. |
| 400 | `invalid_id` | A client-supplied id is not a version 7 UUID. |
| 400 | module-specific | Validation failed; the code names the problem, such as `invalid_spec` or `weak_password`. |
| 401 | `unauthorized` | Credentials are missing where required, or do not check out. |
| 403 | `forbidden` | The caller lacks the permission named in the message. |
| 404 | `not_found` | The record or route does not exist. |
| 404 | `module_disabled` | The route belongs to a module an admin turned off. |
| 409 | `already_exists` | A record with the same key exists. |
| 409 | module-specific | The record changed meanwhile, such as `stale_revision`, or a similar conflict. |
| 422 | `invalid_reference` | The request refers to a record that does not exist. |
| 500 | `database_error` | The database failed; the server log has the cause. |
| 500 | `internal_error` | An unexpected failure inside the server. |
| 502 | `upstream_error` | Keycloak, Vaultwarden or Zulip failed. |
| 503 | `not_ready` | The server has no database yet. Finish setup first. |
| 503 | `db_busy` | Every database connection is busy. Retry in a few seconds. |
| 503 | `chat_starting` | Zulip is still starting, as after a reboot. Retry after the `Retry-After` seconds. |

## Pagination

Lists take `limit` and `cursor` and answer with a page:

```json
{"items": [{"id": "0193…"}, {"id": "0193…"}], "next_cursor": "eyJ0IjoiMjAyNi0xMi0wOVQ…"}
```

- `limit` defaults to 50 and is capped at 200.
- Pass `next_cursor` back unchanged as `cursor` to get the next page. Cursors are opaque.
- `next_cursor` is `null` on the last page.
- Pages are keyset-based, so they stay consistent while records are added.

```sh
omzero api GET '/api/v1/people?limit=100'
omzero api GET '/api/v1/people?limit=100&cursor=eyJ0IjoiMjAyNi0xMi0wOVQ…'
```

Every list has this shape. Some small collections, such as roles, groups, API keys, Docs spaces, page trees, revisions and comments, and the org chart, come whole in one answer: they ignore `limit` and `cursor`, and their `next_cursor` is always `null`.

## Ids and times

- Record ids are version 7 UUIDs, so they sort by creation time. Where a client may choose an id, the server checks that it is a version 7 UUID.
- Times are RFC 3339 in UTC, such as `2026-12-09T20:15:00Z`. Dates are `YYYY-MM-DD`.

## Health and modules

```sh
curl -sk https://203.0.113.7:7443/healthz
# {"ok": true, "version": "0.1.0", "mode": "ready", "services": {"keycloak": "up", "vaultwarden": "up", "zulip": "up"}}
```

`GET /healthz` needs no credentials. `mode` is `setup` until the first admin exists. After that it is `starting` while Keycloak, Vaultwarden or Zulip does not answer yet (for a minute or so after a reboot; `services` says which), then `ready`. Chat requests made while Zulip starts answer `503 chat_starting` with a `Retry-After` header.

`GET /api/modules` lists every module as `{"items": [{"id", "name", "enabled", "kind"}], "next_cursor": null}` (`kind` is `built_in` or `service`), and `PATCH /api/modules/<id>` with `{"enabled": false}` turns one off (admin).

## Setup API

The setup endpoints under `/api/setup` are described in the repository's [setup contract](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/setup-api.md): the steps, the progress object, its event stream, and every input.
