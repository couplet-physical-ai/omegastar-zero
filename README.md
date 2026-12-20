# Omegastar Zero

![The People directory in the desktop app, with the iPhone app showing notifications](docs/assets/hero.png)

Omegastar Zero is a self-hosted, agent-first work operating system. One daemon runs on a Linux VM and keeps its data in a PostgreSQL database you own. People use the desktop app or a browser. Agents use the `omzero` CLI or the built-in MCP server, which reach every operation the app can.

It starts as a blank slate with a directory of people, sign-in and roles, a password vault, chat and a broker for access to outside services. The builder lets you define your own records, APIs and pages without code, and every module can be turned off.

The documentation lives in [`docs/`](docs/index.md): install, modules, agents, building modules, the API and the architecture.

## Quickstart

You need an Ubuntu 24.04 x86_64 VM with at least 8 GB of memory and 20 GB of free disk. You also need a PostgreSQL 14+ database with the UTF-8 encoding that the VM and its K3s pods can reach, so not `localhost` ([K3s](docs/k3s.md#requirements) says why). Its role needs `CREATEROLE` and `CREATEDB` for Tasks, CRM, Sign and the service modules ([Install](docs/install.md#requirements) has the SQL). Open port 7443 on the VM.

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

People, Connections, Access, Passwords, Chat, Meetings, Docs, Tasks, Notifications, ERP, Sign, Drive, Expenses, CRM, Proxmox, Builder, the sidebar, the audit log and MCP. Each one can be turned off. [docs/modules](docs/modules/index.md) lists what each does, its path and whether it is on by default.

## For agents

```sh
bun add -g https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz
OMZ_PASSWORD='…' omzero login https://work.example.com --email ada@example.com
omzero people list --q ada
omzero mcp config        # MCP client snippets
```

See [CLI](docs/agents/cli.md) and [MCP](docs/agents/mcp.md).

## Extending it

There are four ways to add to Omegastar Zero. [docs/build](docs/build/index.md) helps you pick one.

- [Config API](docs/build/config-api.md): a JSON spec becomes a table and a REST API, with no code.
- [Frontend plugin](docs/build/plugin.md): a Module Federation remote using [`@omegastar-zero/sdk`](packages/sdk).
- [Server module](docs/build/server.md): a TypeScript module built into the server, with its own routes, tables and permissions.
- [Service module](docs/build/service.md): a program in any language that runs next to the server, as a K3s image or a binary.

`packages/create-module` scaffolds each kind. [`examples/`](examples) has a plugin over a config API (`tasks-board`) and a service module (`hello-service`).

## Repository

| Path | Holds |
|------|-------|
| `server/` | The server and the `omzero` binary, in TypeScript on Bun. |
| `app/` | The Tauri and React app, for desktop and web. |
| `crates/` | `omz-profile`, the profile file and pinned HTTPS in Rust, for the desktop app. |
| `packages/` | The npm installer, the install TUI, the plugin SDK and the module scaffolder. |
| `contract/` | Wire contracts shared by the app, the CLI and the server. |
| `docs/` | The documentation site. |
| `examples/` | An example plugin with its config API, and an example service module. |

Read [AGENTS.md](AGENTS.md) before changing code, and [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Building from source

```sh
cd server && bun install
bun src/main.ts serve --config ./server.toml           # the server, from source
bun run build                                          # omzero for every target, in ../dist/bin-<target>/
../scripts/dev-release.sh /tmp/omz-dev                 # or one Linux machine's release, to try a change in a server
cd ../app && bun install && bun run build
cd .. && uvx --with mkdocs-material mkdocs build --strict   # the docs site
```

With no `database_url` in the config, the server starts in setup mode and serves `https://localhost:7443/healthz` with a self-signed certificate.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
