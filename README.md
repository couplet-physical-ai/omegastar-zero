# Omegastar Zero

Omegastar Zero is a self-hosted, agent-first work operating system. One Rust daemon runs on a Linux VM next to your own PostgreSQL database. People use it through a desktop app, a web app served by the daemon, or mobile builds. Agents use the `omzero` CLI or the built-in MCP server, which can do everything the app can.

It starts as a blank slate with a directory of people, sign-in and roles, a password vault, chat and a broker for access to outside services. A builder lets you define your own records, APIs and pages, and every module can be turned off.

> Status: early development. The server skeleton runs; the installer, pairing and most modules are being built.

## Quickstart

You need an Ubuntu 24.04 x86_64 VM you can reach over SSH, and a PostgreSQL database the VM can connect to.

1. Install the CLI on your computer with `bun add -g https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz`. The same URL works with `npm install -g`. You can also download the desktop app from the [releases page](https://github.com/couplet-physical-ai/omegastar-zero/releases). Then run `omzero setup`, which opens the app or prints the steps for the web.
2. Deploy the server from the VM:

   ```sh
   ssh you@your-vm
   npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz install
   ```

   The installer sets up podman, the `omzero` binary, `/etc/omegastar-zero/server.toml` and the `omegastar-zero.service` systemd unit. It then starts the daemon in setup mode, which begins pulling service images. The terminal shows each step and a pairing code. The same progress appears in a browser at `https://<vm-address>:7443/install`.
3. Paste the pairing code into the app. The app pins the server's certificate and keeps showing setup progress.
4. Enter your PostgreSQL connection string. The server checks it, creates its schemas, runs migrations and starts Keycloak, Vaultwarden and Zulip on that database.
5. Optionally set a domain, which turns on public certificates and allows Google sign-in. Single sign-on can also wait.
6. Create the first admin account.
7. The app opens with People, Connections, Access, Passwords and Chat. Docs ships turned off. API keys, modules and the builder live under Settings.

## Modules

| Module | What it does |
|--------|--------------|
| People | Directory of people, teams, departments and the org chart. |
| Connections | Broker for outside services: requests, approvals, per-grant keys and a proxy. |
| Access | Sign-in, sessions, API keys and roles, backed by Keycloak. |
| Passwords | A password vault for the team, backed by Vaultwarden. |
| Chat | Team chat, backed by Zulip. |
| Docs | Pages with revisions, comments, templates and search. Off by default. |
| Platform | The builder: your own record types, generated APIs, layout and plugins. |
| MCP | Every API as a tool for agents, over streamable HTTP at `/mcp`. |

## Repository

- `crates/` holds the server crates and the `omzero` binary.
- `app/` holds the Tauri and React app.
- `packages/` holds the npm installer, the install TUI, the plugin SDK and the module scaffolder.
- `contract/` holds the wire contracts shared by the app, the CLI and the server.
- `docs/` holds the documentation site.

Read [AGENTS.md](AGENTS.md) and [RUST-RULES.md](RUST-RULES.md) before changing code, and [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Building from source

```sh
cargo build -p omzero
cargo run -p omzero -- serve --config ./server.toml
cd app && bun install && bun run build
```

With no `database_url` in the config, the server starts in setup mode and serves `https://localhost:7443/healthz` with a self-signed certificate.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
