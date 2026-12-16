# Architecture

```text
 desktop app ─┐                      ┌──────────────── VM (Ubuntu 24.04) ───────────────────┐
 browser ─────┤  HTTPS :7443 / :443  │  omzero serve  (one Rust daemon, systemd)            │
 omzero CLI ──┤ ───────────────────▶ │   ├─ /api/…     module routes, auth, OpenAPI         │
 MCP clients ─┘                      │   ├─ /mcp       MCP over streamable HTTP             │
                                     │   ├─ /kc/*      ──▶ Keycloak     127.0.0.1:8180      │
                                     │   ├─ /vault/*   ──▶ Vaultwarden  127.0.0.1:8280      │
                                     │   ├─ /api/v1/chat/*, /chat/* ──▶ Zulip 127.0.0.1:8380│
                                     │   └─ /          the web app                          │
                                     └───────────────────────┬──────────────────────────────┘
                                                             │ one database, four schemas
                                                             ▼
                                         your PostgreSQL: omz · keycloak · vault · zulip
```

## The daemon

`omzero serve` is an [axum](https://github.com/tokio-rs/axum) server. It reads `/etc/omegastar-zero/server.toml`, then `OMZ_*` environment variables (`OMZ_LISTEN`, `OMZ_DATABASE_URL`, `OMZ_DOMAIN`, `OMZ_DATA_DIR`, `OMZ_WEB_DIR` and others). systemd runs it as `omegastar-zero.service` with `Restart=always`.

Every request goes through one authentication layer, which turns a session, an API key or the setup token into an **actor**: anonymous, a user with roles, an API key with scopes, or the setup client. Handlers take the actor and check a permission such as `people:write` before they act. Admins hold every permission.

The router is assembled from **modules**. Each server crate exports one `ModuleSpec`:

```rust
pub struct ModuleSpec {
    pub id: &'static str,                       // "people", also the permission prefix
    pub name: &'static str,                     // "People"
    pub default_enabled: bool,
    pub migrator: Option<&'static Migrator>,    // the crate's embedded SQL migrations
    pub routes: fn(AppState) -> Router,
    pub openapi: fn() -> OpenApi,               // every operation, for MCP and the CLI
}
```

The server wraps each module's routes in a gate that answers `404 module_disabled` while an admin has the module turned off. Module states live in `omz.modules`. `/api/openapi.json` merges the `openapi` of every enabled module with the generated description of the config APIs.

## Data

All persistent data lives in the PostgreSQL database you gave setup, in four schemas:

| Schema | Owner | Holds |
|--------|-------|-------|
| `omz` | The daemon | Settings, module states, sessions and API key hashes, the audit log, and every module's tables (`omz.people_…`, `omz.connections_…`, `omz.x_<slug>` for config APIs). |
| `keycloak` | Keycloak | Accounts, credentials, roles and groups of the realm `omz`. |
| `vault` | Vaultwarden | Encrypted vault items. |
| `zulip` | Zulip | Channels, messages and chat accounts. |

Each crate embeds its migrations and owns a range of version numbers; one table records them all, and the daemon runs any new ones at start. Secrets the daemon keeps, such as upstream credentials of Connections and the chat accounts' keys, are encrypted with keys stored in the `omz` settings.

Only a few things live on the VM's disk:

| Path | Holds |
|------|-------|
| `/etc/omegastar-zero/server.toml` | Listen address, database URL, domain, and the admin credentials of the bundled services. Mode 0600. |
| `/etc/omegastar-zero/env` | `OMZ_PUBLIC_IP`, when the installer was given one, and on K3s `OMZ_RUNTIME`, `OMZ_K3S_CONFIG` and `OMZ_NAMESPACE`. |
| `/var/lib/omegastar-zero/tls/` | The self-signed certificate and key. |
| `/var/lib/omegastar-zero/acme/` | The Let's Encrypt account and certificates. |
| `/var/lib/omegastar-zero/secrets.json` | Passwords of the local cache containers and Zulip's secret key. |
| `/var/lib/omegastar-zero/setup.json` | Setup progress, until the database exists. |
| `/var/lib/omegastar-zero/pairing.txt` | The pairing code, while setup runs. |
| podman volume `omz-zulip-data` | Chat uploads. |
| podman volume `omz-vault-data` | Vaultwarden's local files. |
| K3s volume claims `omz-zulip-data`, `omz-vault-data` | The same, on K3s, in the server's namespace. |

A backup is a dump of the database plus `/etc/omegastar-zero`, `/var/lib/omegastar-zero` and the two volumes or volume claims.

## Bundled services

Setup runs three services, on rootful podman by default or on [K3s](k3s.md) with `[runtime] kind = "k3s"`:

| Service | Image | Podman | K3s |
|---------|-------|--------|-----|
| Keycloak | `quay.io/keycloak/keycloak` 26.x | container `omz-keycloak`, `127.0.0.1:8180` under `/kc`, health on `9180` | Deployment and Service `omz-keycloak` |
| Vaultwarden | `docker.io/vaultwarden/server` | container `omz-vaultwarden`, `127.0.0.1:8280` under `/vault` | Deployment and Service `omz-vaultwarden` |
| Zulip, with Redis, Memcached and RabbitMQ | `docker.io/zulip/docker-zulip` 11.x | pod `omz-chat`, `127.0.0.1:8380` | Deployment and Service `omz-chat`, one pod |

Each service is described once, as a spec in `omz-setup`'s `services.rs`. A spec lists images, arguments, plain and secret environment, volumes, ports, the readiness probe and the memory limit. It also names host aliases and the containers that share a pod and its hostname. The `omz-runtime` crate carries a spec out on either runtime through one interface: ensure (create, or replace when the spec's fingerprint changed), stop, remove, exec, logs, health and image pulls. Chat setup, upgrades and the `server.runtime.*` operations use it, so they do not know which runtime runs.

- On podman, containers run with `--restart always` and ports published on `127.0.0.1`. `podman-restart.service` brings them back after a reboot, and the daemon starts any that stopped. Secrets go in a 0600 environment file that exists only while the container is created. The fingerprint is the label `omzero.spec`.
- On K3s, each service gets a Deployment (one replica, strategy `Recreate`, service links off), a Service, a Secret and volume claims on `local-path`. They live in the server's namespace, applied with `k3s kubectl` server-side apply. The fingerprint is the annotation `omzero.io/spec`. The daemon finds the Services' cluster IPs, or restricted node ports, once and keeps them as the configured service URLs.

The images are pinned in `omz-runtime`'s `images.rs`. When the daemon starts, and whenever the config changes, it rebuilds the specs and pulls any new image first. It then replaces the services whose fingerprint changed and waits until every one is healthy. Data stays in the database and the volumes. `server.runtime.show` reports the last of these rollouts.

Health checks use the configured URLs: `[keycloak] url`, `[vault] url` and `[zulip] url`, and `[runtime] keycloak_health_url` for Keycloak's management port. Zulip reaches the push bouncer at `host.containers.internal:7445`, which is the podman bridge gateway on podman and the daemon's node address on K3s; `[bouncer] listen` and `[bouncer] url` override both.

Service modules and engines reach the daemon over plain HTTP at `http://127.0.0.1:7480`, its internal listener; on K3s the daemon serves that port on `daemon_address` too. `[services] internal_port` moves it, for example when a second server runs on the same machine for a test:

```toml
[services]
internal_port = 7580
```

The port then changes everywhere modules and engines reach the server: `OMZ_URL`, `OMZ_JWKS_URL`, and the default webhook URLs of the ERP and Tasks.

The daemon is their only door to the outside:

- **Keycloak** at `/kc/*`, so browser sign-in and the Google broker work through the server's own address.
- **Vaultwarden** at `/vault/*`, including the notification websocket.
- **Zulip** is never exposed. The chat module calls it with each person's own Zulip key: `/api/v1/chat/*` forwards to Zulip's `/api/v1/*`, and `/chat/user_uploads/*` and `/chat/user_avatars/*` serve files.
- **Outside services** of [Connections](modules/connections.md) at `/api/v1/connections/<slug>/proxy/*`, with the stored credential added.

## TLS and pinning

The daemon always serves HTTPS.

- Without a domain, it makes a self-signed certificate for its addresses the first time it starts, kept in `/var/lib/omegastar-zero/tls`. It keeps that certificate when the addresses change; only `omzero server certificate rotate-pinned` replaces it. The **fingerprint** is the SHA-256 of the certificate's DER bytes. The pairing code carries it, and the desktop app and the CLI save it in their profile and accept only that certificate; host names are not checked. Browsers show a warning.
- With a domain, the daemon also listens on port 443 and gets a certificate from Let's Encrypt with the TLS-ALPN-01 challenge. Connections that ask for the domain name get that certificate; connections by address keep the pinned one. Profiles for a domain have an empty fingerprint and use the system's trust store.

## Setup state machine

A fresh server starts in **setup mode**. It has no database, answers `503 not_ready` on module routes, and accepts the setup token on `/api/setup/*`. Setup is a fixed list of steps, each `pending`, `running`, `done` or `failed`, with a progress from 0 to 100 that moves only when work moves:

| Step | Phase | What happens |
|------|-------|--------------|
| `images` | images | Pull the service images; progress follows the bytes downloaded. Starts at once. |
| `database` | database | Waits for the connection string, checks it, creates the schemas, migrates. |
| `keycloak`, `vaultwarden`, `zulip` | services | Create and start each container; 50 once it runs, 100 once it is healthy. |
| `identity`, `passwords`, `chat` | bootstrap | Create the realm, roles and clients; the Shared vault organization; the chat organization. |
| `domain` | domain | Waits for a domain or a skip. |
| `sso` | sso | Waits for Google settings or a skip. |
| `admin` | admin | Waits for the first admin, then completes setup. |

The state says which input the server waits for (`needs`: `database`, `domain`, `sso`, `admin` or `null`), and `GET /api/setup/events` streams every change as a server-sent event. A failed step keeps its error in `detail` and can be retried. Progress is saved, so a restart picks up where it stopped. Once the first admin exists, `mode` turns to `ready`, the setup token stops working and the pairing code file is removed.

## Clients

- **The app** is Tauri 2 and React 19. The same build runs as the desktop app and as the web app the daemon serves at `/`. On the desktop, every request goes through a Rust command that pins the server's fingerprint. Each built-in module has a page in `app/src/modules/<id>/`, listed in `app/src/modules/registry.ts`.
- **The layout** of spaces, nav entries and pages comes from the server: a base layout, overlays for audiences, each person's own overlay, and plugin contributions, resolved per person.
- **Plugins** are Module Federation remotes that the app loads at runtime. It shares React, React DOM and `@omegastar-zero/sdk` with them as singletons, so a plugin renders inside the app and calls the API as the signed-in person.
- **The CLI** generates its commands from `/api/openapi.json`, cached per server.
- **MCP** builds its tools from the same document and runs each call through the router in-process, as the caller.

Because the CLI and MCP read the API description at run time, a new module or config API needs no client release.
