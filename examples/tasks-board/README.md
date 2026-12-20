# Tasks board: a plugin

A frontend plugin that shows the records of the config API `tasks` as three columns, To do, Doing and Done, and moves cards between them. It is a Module Federation remote: the app loads it at runtime and shares React, React DOM and `@omegastar-zero/sdk` with it, so every call goes out as the signed-in person.

## Build

```sh
bun install
bun run bundle      # type-checks, builds dist/ and packs tasks-board.tar.gz
```

`package.json` takes the SDK from the latest release. In a checkout of the repository you can use the local copy instead: run `bun install && bun run build` in `packages/sdk`, then `bun add -d file:../../packages/sdk` here.

## Install

1. Create the config API once: `omzero api POST /api/v1/platform/apis --data @apis/tasks.json`.
2. In the app, open **Builder → Plugins → Register**. Use the id `example.tasks-board`, a name, and upload `tasks-board.tar.gz`.
3. Turn the plugin on and choose who it reaches. A **Task board** space with the board appears under More in their sidebar. Its space id is not `tasks`, so it does not meet the built-in Tasks module.

From the CLI instead of step 2 and 3:

```sh
omzero api PUT /api/v1/platform/plugins/example.tasks-board --data '{"name": "Tasks board"}'
curl -H "Authorization: Bearer $OMZ_API_KEY" -H 'Content-Type: application/gzip' \
  --data-binary @tasks-board.tar.gz https://<your-server>/api/v1/platform/plugins/example.tasks-board/versions
omzero api PATCH /api/v1/platform/plugins/example.tasks-board \
  --data '{"enabled": true, "audience": {"everyone": true, "people": [], "roles": [], "groups": []}}'
```

People who see the board need `x.tasks:read` and `x.tasks:write`; admins hold both. The manifest lists them under `requires`, so the board reaches only people who hold both, whatever its audience; grant them under **Access**.
