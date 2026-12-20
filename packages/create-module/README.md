# create-module

Scaffolds a new module of one of four kinds:

- `--kind server`: a TypeScript server module in `server/src/modules/<name>/` with its `ModuleSpec`, routes, migration, OpenAPI document and tests, an app page, and the one-line registrations. Run it from the root of a checkout. The steps it automates are listed under "Add a module" in [AGENTS.md](../../AGENTS.md) and explained in [docs/build/server.md](../../docs/build/server.md).
- `--kind plugin`: a frontend plugin, a Vite Module Federation remote that uses the SDK, with its tests.
- `--kind service`: a service module, a copy of `examples/hello-service` under the new id, next to the checkout's SDK. Explained in [docs/build/service.md](../../docs/build/service.md).
- `--kind config`: a config API spec to edit and create with `omzero`.

```sh
node packages/create-module/bin/create-module.mjs inventory --kind server
node packages/create-module/bin/create-module.mjs --help
```

It is plain Node.js with no dependencies; run it with `node` or `bun`. `bun test` runs its tests.
