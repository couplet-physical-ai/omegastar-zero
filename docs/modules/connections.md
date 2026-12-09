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

## Calling a service

With an API key:

```sh
curl -H "Authorization: Bearer $OMZ_API_KEY" \
  https://work.example.com/api/v1/connections/tickets/proxy/v1/items
```

With the CLI, either through the generated command or the raw request:

```sh
omzero connections proxy tickets --data '{"method": "GET", "path": "/v1/items"}'
omzero api GET /api/v1/connections/tickets/proxy/v1/items
```

Agents use the MCP tool `connections_proxy`, which takes the method, path, query and body as arguments.

## Permissions

| Permission | Allows |
|------------|--------|
| `connections:read` | See the catalogue, request access, see your own requests and grants, and call services you hold a grant for. Approvers decide requests and manage grants of their connections. |
| `connections:admin` | Add, edit and delete connections, set secrets and approvers, grant access to anyone and read the call log. |

Members get `connections:read`.
