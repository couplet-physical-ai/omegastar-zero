# @omegastar-zero/service-sdk

Build an Omegastar Zero [service module](../../docs/build/service.md) in TypeScript. The server runs your service next to itself and signs every request it passes on with a short-lived token in `X-Omz-Actor`. It also gives the service a token of its own to call the server with. This package checks the first and uses the second.

The package is attached to each GitHub release; it is not published to a registry.

```sh
bun add https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero-service-sdk.tgz
```

With npm, run `npm install` with the same URL.

## Who is calling

```ts
import { Hono } from "hono";
import { type OmzVariables, hasPermission, omzHono } from "@omegastar-zero/service-sdk";

const app = new Hono<{ Variables: OmzVariables }>();
app.use("/api/v1/hello/*", omzHono());                       // 401 without a signed caller
app.post("/api/v1/hello/greetings", omzHono({ require: "hello:write" }), (c) => {
  const actor = c.get("actor")!;                             // { id, email, name, permissions, type, keyId?, module }
  return c.json({ by: actor.email });
});
```

Express works the same way with `omzExpress()`, which sets `req.omzActor` and `res.locals.actor`. Without a framework, `verifyActor(request)` takes a `Request`, `Headers`, Node's `req.headers` or the token itself, and answers the actor or `null`.

| Function | What it does |
|----------|--------------|
| `verifyActor(source, options?)` | The actor of a request, or `null` for a missing or bad token |
| `verifyToken(token, options?)` | The token's claims, or an error that says why it is not valid |
| `hasPermission(actor, "hello:approve")` | Whether the caller holds a permission; `<module>:admin` holds every one and `write` holds `read` |
| `refusal(actor, permissions)` | The `401` or `403` answer the server would give, or `null` |
| `omzHono(options?)`, `omzExpress(options?)` | Middleware with `require` (permissions) and `optional` (anonymous callers get through with a `null` actor) |

Tokens are checked against the server's key set at `OMZ_JWKS_URL`, fetched once and kept for ten minutes, and must be for the module in `OMZ_MODULE_ID`. Both variables are set by the server.

## Calling the server as the module

```ts
import { omz } from "@omegastar-zero/service-sdk";

const ada = await omz().people.get(actor.id);
await omz().notify.send({ to: [ada.id], title: "Your request was approved", url: "/p/procure.requests" });
```

`omz()` reads `OMZ_URL` and `OMZ_MODULE_TOKEN`. It has `people.get`, `people.list`, `notify.send` and `chat.send`, which posts as the module's own chat account and throws when the chat server refuses the post. `connections.request` and `connections.proxy` reach outside services through the Connections module, so your service never holds their credentials. `request(method, path, body)` covers anything else. Errors are `OmzError` with the server's `status`, `code`, `message` and `hint`.

## Tests

```ts
import { createTestIssuer } from "@omegastar-zero/service-sdk/testing";

const issuer = createTestIssuer("hello");
issuer.install();                                             // every check now trusts this issuer
const response = await app.request("/api/v1/hello/greetings", {
  method: "POST",
  headers: issuer.headers({ permissions: ["hello:write"] }),
});
```

`issuer.mint(claims)` gives a token, with a test person's values for whatever you leave out; `expiresIn: -10` makes an expired one.
