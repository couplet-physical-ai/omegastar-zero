# Errors

Every failed request answers with a matching HTTP status and this body:

```json
{"error": {"code": "not_found", "message": "person not found", "hint": "Check the id or path."}}
```

- `code` is a stable snake_case identifier for programs to match on.
- `message` describes the failure for people. Its wording may change between releases.
- `hint` tells the caller what to do next.
- `fields`, when present, maps the name of each body field that failed validation to a message about it.

## Codes

| Status | Code | When |
|--------|------|------|
| 400 | `invalid_cursor` | The `cursor` parameter was not made by the server. |
| 400 | `invalid_id` | A client-supplied id is not a version 7 UUID. |
| 400 | `bad_request` | The body is not valid JSON, or the path or query does not parse. |
| 400 | module-specific | The request failed validation; the code names the problem. |
| 401 | `unauthorized` | Credentials are missing where required, or do not check out. |
| 403 | `forbidden` | The caller lacks the permission named in the message. |
| 404 | `not_found` | The record or route does not exist. |
| 404 | `module_disabled` | The route belongs to a module an admin turned off. |
| 409 | `already_exists` | A record with the same key exists. |
| 409 | `database_already_set` | Setup tried to attach a second database. |
| 409 | module-specific | The record changed meanwhile, or a similar conflict. |
| 413 | `body_too_large` | The body is over the endpoint's size limit. |
| 415 | `unsupported_media_type` | The body is not sent as `application/json`. |
| 422 | `invalid_body` | The JSON body misses a field, has an unknown one or a wrong type. |
| 422 | `invalid_reference` | The request refers to a record that does not exist. |
| 500 | `database_error` | The database failed. The server log has the cause. |
| 500 | `migration_failed` | A schema migration failed at startup or during setup. |
| 500 | `internal_error` | An unexpected failure inside the server. |
| 502 | `upstream_error` | A bundled service such as Keycloak, Vaultwarden or Zulip failed. |
| 503 | `not_ready` | The server has no database yet. Finish setup first. |
| 503 | `db_busy` | Every database connection is busy. Retry in a few seconds. |
| 503 | `chat_starting` | Zulip is still starting, as after a reboot; the answer has `Retry-After`. |

Modules add their own codes, documented with their endpoints.
The sign-in codes, such as `password_change_required` and `last_credential`, are in [auth-api.md](auth-api.md).
