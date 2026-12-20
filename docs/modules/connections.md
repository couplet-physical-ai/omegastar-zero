# Connections

Connections is a broker for outside services. An admin adds a service with its base URL and credential once. People ask for access, an approver grants it, and from then on they call the service through the server, which adds the stored credential on the way out. Nobody but the server ever sees the upstream secret.

![The service catalogue](../assets/screens/connections.png)

## Concepts

- **Connection.** A catalogue entry: a name, a slug, a description, the base URL and how to authenticate. The authentication kind is `bearer`, `header` (a named header), `basic`, `query` (a named query parameter) or `none`.
- **Secret.** The upstream credential, encrypted at rest with the server's key. It is write-only: the API never returns it.
- **Approvers.** People and groups who may decide requests for a connection.
- **Request.** A person asks for `read` or `write` access with a reason. An approver approves, optionally lowering the level or setting an expiry, or denies.
- **Grant.** Access to one connection for a person or a group, at `read` or `write`, with an optional expiry. Grants can also be made directly, without a request, and revoked at any time.
- **Proxy.** `/api/v1/connections/<slug>/proxy/<path>` forwards the request to the service's base URL plus `<path>`. `GET` and `HEAD` need a `read` grant; any other method needs `write`.
- **Call log.** Each proxied call is logged with the caller, method, path and status.

## Connect a service

An admin adds the service, stores its credential and names who decides requests. In the app this is **Add connection**; with the CLI:

```sh
omzero connections create --data '{"name": "Tickets", "slug": "tickets", "description": "The support desk", "base_url": "https://tickets.example.com", "auth_kind": "header", "auth_parameter": "X-Api-Key"}'
omzero connections secret set tickets --data @/dev/stdin < secret.json   # {"secret": "…"}, or piped from a password manager
omzero connections approvers set tickets --data '{"people": ["<person id>"], "groups": []}'
```

How the server sends the credential, by `auth_kind`:

| `auth_kind` | `auth_parameter` | Sent as |
|-------------|------------------|---------|
| `bearer` | none | `Authorization: Bearer <secret>` |
| `header` | the header's name, such as `X-Api-Key` | that header, with the secret as its value |
| `basic` | none | `Authorization: Basic …`, from a secret written `user:password` |
| `query` | the parameter's name, such as `api_key` | that query parameter, added to every call |
| `none` | none | nothing; the connection takes no secret |

Approvers are person and group ids; `omzero people list` and `omzero access groups list` show them. Managing a connection does not let you call it: an admin needs a grant like anyone else, and can make one with `omzero connections grant create`.

To rotate the secret, run `secret set` again with the new value; the next call uses it. A connection holds one secret, so calls fail with the service's own `401` between the moment the server has the new key and the moment the service accepts it. Where the service allows two keys at once, add the new one there first, then set it here, then retire the old one.

Deleting a connection removes its grants and requests. Its call log stays.

Admins read the call log with `omzero connections call log`, newest first, every connection at once. It takes no options and names callers by id, so pick rows with `--json` and `jq`, and look names up with `omzero people list`. Refused calls are in it too; query strings are not. A call through `proxy` or MCP logs its path as sent (`/v1/items`); a call through the path form `/proxy/v1/items` logs it without the leading slash (`v1/items`).

## Calling a service

With an API key, which anyone makes for themselves in **Settings → My API keys** or with `omzero keys create --data '{"name": "tickets"}'`:

```sh
curl -H "Authorization: Bearer $OMZ_API_KEY" \
  https://work.example.com/api/v1/connections/tickets/proxy/v1/items
```

A server without a domain has a certificate no authority signed, so curl refuses it. Use `omzero api` there, which checks the fingerprint the profile saved.

With the CLI, either through the generated command or the raw request:

```sh
omzero connections proxy tickets --data '{"method": "GET", "path": "/v1/items"}'
omzero api GET /api/v1/connections/tickets/proxy/v1/items
```

Agents use the MCP tool `connections_proxy`. It takes the slug, and the call under `body`, with `query` as the query string without the `?`:

```json
{"slug": "tickets", "body": {"method": "GET", "path": "/v1/items", "query": "status=open&limit=5"}}
```

The answer is the service's own: its status, and its body as it sent it. A `404` from the service comes back as `404` with the service's JSON, not the server's error shape.

A person without a grant gets `403` with the code `forbidden` and the message `missing permission connections:grant`. That means a grant on this connection, not a permission in Access, and the hint names the connection. They ask for one with `omzero connections request access --data '{"connection_slug": "tickets", "level": "read", "reason": "…"}'`.

### From a plugin or a service module

A plugin calls a connection as the person viewing it, so each viewer needs a grant of their own:

```ts
import { coreRequest, useCoreQuery } from "@omegastar-zero/sdk";

const access = useCoreQuery<{ items: { connection_slug: string; level: string }[] }>("/connections/my-access");
const answer = await coreRequest("POST", "/connections/tickets/proxy-call", { method: "GET", path: "/v1/items", query: "status=open" });
```

`coreRequest` resolves with the service's own body when the service answers `2xx`. Otherwise it rejects with an error whose `status` and `code` tell the cases apart:

| Case | `status` | `code` |
|------|----------|--------|
| The viewer has no grant | `403` | `forbidden` |
| No connection has that slug, or it was deleted | `404` | `not_found` |
| The service answered with an error, such as a stale key | the service's own | `http_error`, with the service's body as the message |

`/connections/my-access` lists the viewer's grants as `{ items: [{ connection_slug, connection_name, level, expires_at }] }`. A page can then offer to ask for access before it calls.

`POST /connections/requests` with `connection_slug`, `level` and `reason` asks for access from the page:

```tsx
const mine = access.data?.items.some((grant) => grant.connection_slug === "tickets");
if (!mine) {
  await coreRequest("POST", "/connections/requests", { connection_slug: "tickets", level: "read", reason: "To list my tickets" });
}
```

The plugin scaffolder writes a page over a config API. For a page over a connection, delete `apis/`, `src/notes.ts` and its test. Keep the page's logic in a plain module, such as `src/tickets.ts`, that a test drives with a fake `coreRequest`:

```ts
import type { HttpMethod } from "@omegastar-zero/sdk";

export type Fetch = (method: HttpMethod, path: string, body?: unknown) => Promise<unknown>;
export type Outcome = { kind: "items"; items: unknown[] } | { kind: "no_grant" } | { kind: "gone" } | { kind: "service"; status: number; message: string };

export async function listTickets(call: Fetch): Promise<Outcome> {
  try {
    const body = (await call("POST", "/connections/tickets/proxy-call", { method: "GET", path: "/v1/items" })) as { items: unknown[] };
    return { kind: "items", items: body.items };
  } catch (e) {
    const status = e instanceof Error && "status" in e ? Number(e.status) : 0;
    const code = e instanceof Error && "code" in e ? String(e.code) : "";
    if (code === "forbidden") return { kind: "no_grant" };
    if (code === "not_found") return { kind: "gone" };
    return { kind: "service", status, message: e instanceof Error ? e.message : String(e) };
  }
}
```

The page passes `coreRequest` and shows each outcome: the list, a request form for `no_grant`, and the service's message otherwise. A test passes a function that resolves or throws `Object.assign(new Error("…"), { status: 403, code: "forbidden" })`.

A [service module](../build/service.md#outside-credentials) calls with its own grant instead, through `omz().connections.proxy`, so the people using it need none.

## Permissions

| Permission | Allows |
|------------|--------|
| `connections:read` | See the catalogue, request access, see your own requests and grants, and call services you hold a grant for. Approvers decide requests and manage grants of their connections. |
| `connections:admin` | Add, edit and delete connections, set secrets and approvers, grant access to anyone and read the call log. |

Members get `connections:read`.
