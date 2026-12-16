# Hello service: a service module

A small service module in Bun and Hono, to read before you port an app of your own ([Service module](../../docs/build/service.md) has the whole contract). People greet each other: the service keeps greetings in its own table, has two operations, a page in the app, and notifies whoever was greeted.

| Piece | Where |
|-------|-------|
| Manifest | `omz-module.json`: an image, its own schema, the `hello:greet` permission, `hello:read` for members, a secret, a public path and events |
| Who is calling | `src/app.ts` checks `X-Omz-Actor` with `omzHono()` from `@omegastar-zero/service-sdk` |
| Its table | `src/store.ts`, `greetings` in the schema `DATABASE_URL` points at |
| Operations | `hello.greetings_list` and `hello.greetings_create` in `src/openapi.ts`, so MCP has `hello_greetings_list` and the CLI `omzero hello greetings-list` |
| Notification | `omz().notify.send(…)` when someone is greeted |
| Page | `ui/`, a Module Federation remote with the Greetings page |

## Build

```sh
bun install
bun run build      # ui/dist, then dist/hello-service: one executable with the UI inside
bun test
```

`HELLO_TARGET=bun-linux-x64 bun run build` builds for another machine. `bun run image` also builds the image `localhost/omz-hello-service:0.1.0` with buildah, with the manifest at `/omz-module.json`. To run it on a K3s node without a registry, import it into the node's containerd: `buildah push localhost/omz-hello-service:0.1.0 docker-archive:hello.tar:localhost/omz-hello-service:0.1.0 && sudo k3s ctr images import hello.tar`.

## Install

On the server, with the image built there (or pushed to a registry and named in `runtime.image`):

```sh
omzero modules install omz-module.json
omzero modules list
```

To run the single executable under systemd instead, copy it to the server and use `"runtime": {"binary": "/opt/hello-service", "port": 3000}` in the manifest.

Members can read greetings; sending one needs `hello:greet`, which an admin grants under **Access**. The page is under **Hello → Greetings** in the sidebar.

## Run it on its own

`bun src/main.ts` serves on port 3000 with greetings in memory and the UI from `ui/dist`. Without the server in front nothing signs requests, so only `/healthz`, `/openapi.json`, `/ui/…` and the public `/api/v1/hello/ping` answer; the tests in `test/` sign requests with `createTestIssuer`.
