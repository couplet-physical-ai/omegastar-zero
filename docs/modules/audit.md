# Audit log

Every module writes what people, agents and API keys change into one audit log: who acted, the action, its target, when, and details such as the outcome. The audit module reads that log. It changes nothing and has no tables of its own.

## In the app

Admins find it under **Settings → Audit log**. The list shows the newest entries first, with the time, who, the action, the target and the result. Who and Target are names, never ids. A deleted target keeps the last name the log knew, or reads "Deleted page" and so on. Filter by module, action, person and a date range. **Load more** fetches older entries. Select an entry to see all of it, including its details.

## Reading it as an agent

```sh
omzero audit list --module people --limit 20
omzero audit list --action drive.share --from 2026-12-01T00:00:00Z
omzero api GET '/api/v1/audit?actor=<person id>&limit=50'
```

The MCP tool is `audit_list`. The answer is a page, `{"items": [...], "next_cursor": "…"}`. Pass `next_cursor` back as `cursor` for the next page. Each item has `id`, `at`, `actor_kind`, `actor_id`, `action`, `target` and `data`.

| Parameter | Meaning |
|-----------|---------|
| `module` | The part of the action before its first dot, such as `people` for `people.delete`. |
| `actor` | The id of the person who acted. |
| `action` | One action, exactly, such as `crm.deals.update`. |
| `from`, `to` | Times in RFC 3339, both included. |
| `limit` | 50 by default, at most 200. |

## Permissions

| Permission | Allows |
|------------|--------|
| `audit:read` | Read the audit log. |

Admins hold it. Give it to someone else through a custom role in [Access](access.md).

## Writing entries from a module

A server module records its changes with `audit.record(tx, actor, action, target, data)` in the transaction that made them; see [Server module](../build/server.md). Name actions `<module>.<verb>`, so the module filter finds them. Put the target's name in `data.name`, so the log can name it after it is deleted.
