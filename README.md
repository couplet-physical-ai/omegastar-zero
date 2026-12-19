# Omegastar Zero

![The People directory in the desktop app, with the iPhone app showing notifications](docs/assets/hero.png)

Omegastar Zero is a self-hosted, agent-first work operating system. One daemon runs on a Linux VM and keeps its data in a PostgreSQL database you own. People use the desktop app or a browser. Agents use the `omzero` CLI or the built-in MCP server, which reach every operation the app can.

It starts as a blank slate with a directory of people, sign-in and roles, a password vault, chat and a broker for access to outside services. The builder lets you define your own records, APIs and pages without code, and every module can be turned off.

The documentation lives in [`docs/`](docs/index.md): install, modules, agents, building modules, the API and the architecture.

## Quickstart

You need an Ubuntu 24.04 x86_64 VM with at least 8 GB of memory and 20 GB of free disk, and a PostgreSQL 14+ database the VM can reach. Open port 7443 on the VM.

1. On the VM, install Node.js for `npx` and run the installer as root:

   ```sh
   sudo apt-get update && sudo apt-get install -y nodejs npm
   sudo npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz install
   ```

   It installs K3s when the VM has none, the `omzero` binary, `/etc/omegastar-zero/server.toml` and the `omegastar-zero.service` unit, then starts the daemon in setup mode. The terminal shows each step, a pairing code and a browser link of the form `https://<vm-address>:7443/install#t=…`.
2. Paste the pairing code into the desktop app from the [releases page](https://github.com/couplet-physical-ai/omegastar-zero/releases), or open the browser link. The app pins the server's certificate and shows setup progress.
3. Enter your PostgreSQL connection string. The server creates its schemas, runs its migrations and starts Keycloak, Vaultwarden and Zulip on that database.
4. Optionally set a domain, which brings a public certificate and allows Google sign-in.
5. Create the first admin. The app opens with People, Connections, Access, Passwords and Chat.

The full guide, with the Google setup, upgrades, uninstalling and troubleshooting, is [docs/install.md](docs/install.md).

## Modules

| Module | What it does |
|--------|--------------|
| People | Directory of people, teams, departments and the org chart. |
| Connections | Broker for outside services: requests, approvals, grants and a credential-injecting proxy. |
| Access | Sign-in, sessions, API keys, roles and groups, backed by Keycloak. |
| Passwords | A password vault for the team, backed by Vaultwarden. |
| Chat | Team chat, backed by Zulip. |
| Docs | Pages with revisions, comments, templates and search. Off by default. |
| Builder | Your own record types with generated APIs, the layout, and plugins. |
| MCP | Every API operation as a tool for agents, at `/mcp`. |

## For agents

```sh
bun add -g https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz
OMZ_PASSWORD='…' omzero login https://work.example.com --email ada@example.com
omzero people list --q ada
omzero mcp config        # MCP client snippets
```

See [CLI](docs/agents/cli.md) and [MCP](docs/agents/mcp.md).

## Extending it

- [Config API](docs/build/config-api.md): a JSON spec becomes a table and a REST API, with no code.
- [Frontend plugin](docs/build/plugin.md): a Module Federation remote using [`@omegastar-zero/sdk`](packages/sdk).
- [Server module](docs/build/server.md): a TypeScript module built into the server, with its own routes, tables and permissions.

`packages/create-module` scaffolds each kind, and [`examples/`](examples) has a plugin and a config API.

## Repository

| Path | Holds |
|------|-------|
| `server/` | The server and the `omzero` binary, in TypeScript on Bun. |
| `app/` | The Tauri and React app, for desktop and web. |
| `crates/` | `omz-profile`, the profile file and pinned HTTPS in Rust, for the desktop app. |
| `packages/` | The npm installer, the install TUI, the plugin SDK and the module scaffolder. |
| `contract/` | Wire contracts shared by the app, the CLI and the server. |
| `docs/` | The documentation site. |
| `examples/` | Example plugin and config API. |

Read [AGENTS.md](AGENTS.md) before changing code, and [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Building from source

```sh
cd server && bun install
bun src/main.ts serve --config ./server.toml           # the server, from source
bun run build                                          # omzero for every target, in ../dist/bin-<target>/
cd ../app && bun install && bun run build
cd .. && uvx --with mkdocs-material mkdocs build --strict   # the docs site
```

With no `database_url` in the config, the server starts in setup mode and serves `https://localhost:7443/healthz` with a self-signed certificate.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
