# Server HTTP API: setup, health and conventions

The server speaks JSON over HTTPS, on port `7443` unless configured otherwise.

## Conventions

- Errors use one shape, described in [errors.md](errors.md).
- Lists take `?limit=` and `?cursor=` and answer `{"items": […], "next_cursor": "…"}`. The `limit` defaults to 50 and is capped at 200, and a `next_cursor` of `null` marks the last page. Pass cursors back unchanged.
- Ids are version 7 UUIDs, so they sort by creation time.

## Authentication

Every request may carry one of:

| Credential | Used by |
|------------|---------|
| Cookie `omz_session` | The app, after signing in. |
| `Authorization: Bearer omz_…` | API keys, for the CLI, agents and scripts. |
| `Authorization: Setup <token>` | Setup endpoints, until setup completes. |
| `Authorization: Local <token>` | Root on the server machine, over the loopback only; see [server-api.md](server-api.md#local-root-access). |

A request without credentials is anonymous. Credentials that do not check out get `401 unauthorized`.

## Health

`GET /healthz` needs no credentials and answers:

```json
{"ok": true, "version": "0.1.0", "mode": "starting", "services": {"keycloak": "up", "vaultwarden": "up", "zulip": "starting"}}
```

`mode` is `setup` until the first admin exists. After that it is `ready` when Keycloak, Vaultwarden and Zulip all answer their health checks. It is `starting` while any of them does not, as for a minute or so after a reboot. `services` gives each one's state, `up` or `starting`; it is absent in setup mode, where the setup steps report the services.

While Zulip is starting, chat requests answer `503` with the error code `chat_starting` and a `Retry-After` header instead of failing.

## Setup

`GET /api/setup/state` and `GET /api/setup/events` answer anyone while the server is in setup mode, so an install page or terminal can show progress. With `Authorization: Setup <token>` the answer also carries `pairing_code`. Every `POST` needs the token. Once setup completes, the token stops working and the `POST` endpoints answer `409 setup_complete`.

### `GET /api/setup/state`

```json
{
  "phase": "images",
  "steps": [
    {"id": "images", "label": "Download service images", "status": "running", "progress": 50, "detail": "pulling keycloak 42s, docker-zulip 42s, rabbitmq 3s"},
    {"id": "database", "label": "Connect the database", "status": "pending", "progress": 0, "detail": ""}
  ],
  "needs": "database",
  "done": false,
  "pairing_code": "OMZ1-…"
}
```

- `steps` always lists these ids, in this order: `images`, `database`, `keycloak`, `vaultwarden`, `zulip`, `identity`, `passwords`, `chat`, `domain`, `sso`, `admin`.
- `steps[].status` is one of `pending`, `running`, `done` or `failed`. A failed step's `detail` holds the error. A skipped step is `done` with the detail `skipped`.
- `steps[].progress` runs from 0 to 100 and moves only when work moves. For `images` it is the share of images downloaded. For the services it is 50 once a container runs and 100 once it is healthy.
- While images download, three at a time, the `images` detail is `pulling <image> <seconds>s, …`: each running download with the whole seconds since it started, updated every second. `<image>` is the last part of the image name without its tag. Once the step is done the detail says how many images were pulled.
- `keycloak`, `vaultwarden` and `zulip` each start once the database is connected and the service's own images are on the node. Keycloak may start while the Zulip images still download.
- `phase` is the phase of the first step that is not done: `images`, `database`, `services`, `bootstrap`, `domain`, `sso`, `admin`, or `done`.
- `needs` names the input the server waits for: `database`, `domain`, `sso`, `admin`, or `null` when it waits for nothing. The images download while the server waits for the database. `domain`, `sso` and `admin` are asked in that order once every service is up and bootstrapped.
- `done` turns `true` once the first admin exists.
- `pairing_code` is present only for requests with the setup token.

### `GET /api/setup/events`

A server-sent event stream. The first event carries the current state; each later event carries the same object as `GET /api/setup/state`, sent whenever it changes.

### `POST /api/setup/database`

Body `{"url": "postgres://user:password@host:5432/db"}`. The server first refuses a host that names this machine (`localhost`, `127.0.0.0/8`, `::1` or `0.0.0.0`): the services run in K3s pods, where that host is the pod itself. Then it connects, with a 10 second limit. It checks that the role may create schemas (`has_database_privilege(…, 'CREATE')`) on PostgreSQL 14 or newer. It creates the schemas `omz`, `keycloak`, `vault` and `zulip`, and runs the migrations. It answers with the state, whose `database` step detail warns when `max_connections` is under 60 and when the role lacks `CREATEROLE` or `CREATEDB`. The services then start on that database.

Errors: `400 invalid_database_url`, `400 database_on_loopback`, `400 database_unreachable`, `400 database_no_create`, `400 database_too_old`, `400 database_not_utf8`, `400 database_in_use`, each with `error.fields.url`. `database_in_use` means the database already holds a server that finished setup (`omz.settings` has `setup.complete` set to `true`); the server stays in setup mode.

### `POST /api/setup/domain`

Body `{"domain": "work.example.com", "meetings": true}`, or `{"domain": null}` to keep using the address and the pinned certificate. `meetings` (optional, default true) turns Meetings on at `meet.<domain>` when setup completes.

With a domain the server also listens on port 443 and gets a certificate from Let's Encrypt. Let's Encrypt checks with TLS-ALPN-01, so port 443 must be reachable from the internet and the name must resolve to the server. Connections to the domain name get that certificate once it is issued; connections by address keep the pinned self-signed one. The public URLs of sign-in, Vaultwarden and Zulip move to the domain. Errors: `400 invalid_domain` with `error.fields.domain`.

After setup, `PUT /api/v1/server/domain` changes or removes the domain (`contract/server-api.md`).

### `POST /api/setup/sso`

Body `{"google": {"client_id": "…", "client_secret": "…"}}`, or `{"google": null}` to skip single sign-on for now. Google needs a domain: `400 domain_required` without one.

### `POST /api/setup/admin`

Body `{"name": "Ada Example", "email": "ada@example.com", "password": "…"}` with a password of at least 8 characters. Creates the first admin and completes setup. The answer is `{"api_key": "omz_k_…", "session": "omz_s_…"}`. When an earlier try created the person and then failed, a retry with the same email reuses that person with the new password and the admin role. Errors: `400 invalid_name`, `400 invalid_email`, `400 weak_password`, with `error.fields` naming `name`, `email` or `password`.

### `POST /api/setup/retry`

Body `{"step": "<step id>"}`. Runs a failed step again; an input step waits for its input again. `409 step_not_failed` when the step has not failed.

Every `POST` answers `409 setup_step_not_expected` when the server does not wait for that input now.

A step a `POST` starts runs to its end even when the client goes away, as when a tab closes or Ctrl-C stops `omzero setup`. It ends `done` or `failed` and never stays `running`, so a failed input step is asked for again.

## Runtime layout

What setup builds on the server, for modules that work with the bundled services:

| K3s Deployment and Service | Image | Listens |
|-----------|-------|---------|
| `omz-keycloak` | `quay.io/keycloak/keycloak:26.8.2` | port 8180 under `/kc`, health on port 9180 |
| `omz-vaultwarden` | `docker.io/vaultwarden/server:1.37.5` | port 8280 under `/vault` |
| `omz-chat`: the container `zulip`, with `zulip-redis`, `zulip-memcached`, `zulip-rabbitmq` | `docker.io/zulip/docker-zulip:11.6-0` | port 80 |

- The services run in the server's K3s namespace (`[runtime] namespace`, `omz` by default). K3s restarts a pod that fails and brings them back after a reboot. [K3s](../docs/k3s.md) lists the objects.
- The chat module runs `manage.py` in the `zulip` container of `omz-chat` with `k3s kubectl exec`.
- The setting `chat.external_host` holds Zulip's `EXTERNAL_HOST`: `<address>:<port>`, or the domain once one is set. It is written whenever the chat Deployment is applied.
- `server.toml` gets `[keycloak] url, admin_user, admin_password` (the master realm admin), `[vault] url, admin_password` (the Vaultwarden admin token) and `[zulip] url`. These are the addresses where the Services answer; the daemon looks them up once.
- `data_dir` holds `tls/` (the self-signed pair, made again when the server's addresses change), `acme/` (Let's Encrypt account and certificates), `secrets.json` (the caches' passwords and Zulip's secret key), `setup.json` (setup progress until the database exists, then also the setting `setup.state`) and `pairing.txt` (the pairing code, mode 0600, removed when setup completes).
- `omzero install` copies the `web/` directory found next to the binary (the release archive's layout) into the release's directory under `/usr/local/lib/omegastar-zero/versions/`. It links `/usr/local/share/omegastar-zero/web` to `/usr/local/lib/omegastar-zero/current/web` and sets `web_dir` to that link, so an update switches the web app with the binary.
- The server passes the client's socket address to handlers (`ConnectInfo<SocketAddr>`), so proxied services can get `X-Forwarded-For`.
- The server finds its public address from `OMZ_PUBLIC_IP` (`none` skips it), else by asking `https://api.ipify.org` with a 5 second limit; its own non-loopback IPv4 addresses follow.

## Modules

- `GET /api/modules` lists every module as `{"items": [{"id", "name", "enabled", "kind"}], "next_cursor": null}`. `kind` is `built_in`, or `service` for an installed [service module](../docs/build/service.md), listed after the built-in ones.
- `PATCH /api/modules/<id>` with `{"enabled": true}` or `{"enabled": false}` turns a module on or off. It needs the `admin` role. The routes of a disabled module answer `404 module_disabled`. Turning a service module off also stops its process, its operations and its UI.
