# Server administration API: local root access, domain, certificates and Google sign-in

These endpoints change how the server is reached after setup. They need the `admin` permission, or local root access. Every change is written to the audit log.

## Local root access

Root on the server machine can call every endpoint as an admin, without signing in. This is how `sudo omzero server …` and `sudo omzero admin …` work on the server, and how an operator gets back in after losing every admin account.

- On every start the daemon writes a new random token to `<data_dir>/local-admin.token` (`/var/lib/omegastar-zero/local-admin.token` on an installed server), mode `0600`, owned by root. A token read before a restart stops working.
- A request sends it as `Authorization: Local <token>`.
- The server accepts it only from a loopback peer (`127.0.0.1` or `::1`). From any other address, or with a token that is not the current one, the answer is `401 unauthorized`.
- The caller is the actor `local_root`. It holds every permission, has no person id, and the audit log records it with `actor_kind = "local_root"` and a null `actor_id`. Endpoints that need a person (your own vault, your own API keys) refuse it.
- During setup it may also call the setup endpoints, like the holder of the setup token.

`omzero` uses it with `--local`, with `OMZ_LOCAL=1`, and on its own when run as root on the server machine, unless `OMZ_URL` or `OMZ_PROFILE` names another server. It reads the server config (`OMZ_CONFIG`, else `/etc/omegastar-zero/server.toml`), connects to `https://127.0.0.1:<listen port>` and pins the certificate the server shows for its addresses, as `omzero status` does.

## Common rules

- Every endpoint needs the `admin` permission or local root access: `401 unauthorized` without credentials, `403 forbidden` without the permission.
- Changes need setup to be complete; before that the setup flow covers the domain and Google sign-in: `409 setup_incomplete`.
- Each operation has a stable id, so it is also the MCP tool `server_domain_show` and the command `omzero server domain show`, and so on. `GET` and `POST …/domain/check` are read-only. `PUT` and `DELETE` are idempotent; `DELETE` is marked destructive.
- Every change is audited with the operation id as the action (`server.domain.set`, …) and never with a secret or a private key.

## Domain

### `GET /api/v1/server/domain` (`server.domain.show`)

```json
{
  "domain": "work.example.com",
  "status": "active",
  "certificate": {"source": "acme", "names": ["work.example.com"], "issuer": "R11",
                  "not_after": "2027-03-16T09:12:00Z"},
  "fingerprint": "ab12…",
  "public_ip": "203.0.113.7",
  "public_url": "https://work.example.com",
  "error": null,
  "google": {"enabled": false,
             "redirect_uri": "https://work.example.com/kc/realms/omz/broker/google/endpoint"},
  "custom_certificate": null,
  "apply": {"status": "done", "detail": "services use https://work.example.com"},
  "hostnames": [],
  "services": [{"id": "meet", "label": "Meetings", "enabled": true}]
}
```

| Field | Meaning |
|-------|---------|
| `status` | `none` without a domain, else the domain certificate's state: `issuing`, `active` or `error`. |
| `certificate` | What browsers get for the domain, or the pinned certificate without one. `source` is `self_signed`, `acme` or `custom`. |
| `fingerprint` | SHA-256 of the pinned certificate. Connections by address always get it, so it never changes with the domain or the addresses; only `server.certificate.rotate_pinned` changes it. |
| `error` | Why the certificate failed, `{code: "certificate_failed", message}`; the server keeps retrying. |
| `google.redirect_uri` | The authorized redirect URI to add to the Google OAuth client; null without a domain. |
| `custom_certificate` | The uploaded certificate, if any. |
| `apply` | The background job that moves sign-in, Vaultwarden, Zulip and the domain services after a change: `idle`, `running`, `done` or `failed`, with a detail. |
| `hostnames` | The service hosts, as `GET /api/v1/server/hostnames` lists them. |
| `services` | Core services that need the domain, such as Meetings. |

Once the domain's certificate is active, every response of the server carries `x-omz-public-url: https://<domain>`; clients paired by address use it to move to the domain (`contract/profile.md`).

### `POST /api/v1/server/domain/check` (`server.domain.check`)

Body `{"domain": "work.example.com", "meetings": true}` (`meetings` optional, default true: also give the advice Meetings needs). Read-only preflight:

```json
{
  "domain": "work.example.com",
  "expected_ips": ["203.0.113.7", "10.0.0.4"],
  "resolves_to": [],
  "matches": false,
  "port_443": "unknown",
  "ready": false,
  "advice": [
    "work.example.com has no DNS record yet. Add an A record for work.example.com pointing to 203.0.113.7; …",
    "To try it without DNS, use 203-0-113-7.sslip.io: it always resolves to 203.0.113.7."
  ],
  "hostnames": []
}
```

- `expected_ips` are the server's addresses, the public one first. `matches` is true when the domain resolves and every A/AAAA record names one of them.
- `port_443` is `open`, `closed` (refused) or `unknown` (no answer in time: a firewall that drops packets, or a network that cannot reach its own public address). The server listens on 443 for the moment of the check when nothing does, so the answer is about the network.
- `ready` is `matches` and a port that is not `closed`.
- `advice` lists what to fix in plain words, empty when there is nothing to do.
- `hostnames` checks `<prefix>.<domain>` of each service host; they do not block `ready`.

Errors: `400 invalid_domain` with `error.fields.domain`.

### `PUT /api/v1/server/domain` (`server.domain.set`)

Body `{"domain": "work.example.com", "skip_checks": false, "meetings": null}`.

1. Unless `skip_checks`, runs the preflight: `409 domain_not_ready` when it is not ready, with the advice as the message.
2. Saves the domain to `server.toml`, starts serving port 443 and asks for its certificates at once, without a restart. Let's Encrypt validates with TLS-ALPN-01 on port 443.
3. Answers `202` with the view, while sign-in, Vaultwarden and Zulip move to `https://<domain>` in the background (`apply`), and the domain services follow `meetings`.

`meetings` turns Meetings (`meet.<domain>`) on or off in the same step; absent or null means on for a new domain and unchanged for the same one. The same domain again answers `200` and changes nothing, unless the last `apply` failed (it runs again) or `meetings` is given.

Errors: `400 invalid_domain` with `error.fields.domain`, `409 domain_not_ready`, `409 setup_incomplete`.

### `DELETE /api/v1/server/domain` (`server.domain.remove`)

Stops serving port 443, removes the domain from `server.toml`, moves the services back to `https://<address>:<port>` and turns the domain services off, in the background. Answers `202`, or `200` when there was no domain. Without a domain, a failed move of the services runs again and the answer is `202`. Connections keep the pinned certificate throughout.

Errors: `409 google_needs_domain` while Google sign-in is on: remove it first.

## Certificates

The server answers with one of three certificates, chosen by the name the client asks for (SNI):

1. An uploaded certificate, for the DNS names it covers (`*.example.com` covers one label).
2. A Let's Encrypt certificate, for the domain and each `<prefix>.<domain>`.
3. The pinned self-signed certificate, for addresses and anything else.

The Let's Encrypt authority can be changed for a private ACME server:

```toml
# server.toml
[acme]
directory = "https://acme.internal.example.com/directory"
ca_root = "/etc/omegastar-zero/acme-root.pem"   # when its HTTPS certificate is not publicly trusted
contact = "mailto:ops@example.com"              # optional
```

or with `OMZ_ACME_DIRECTORY`, `OMZ_ACME_CA_ROOT` and `OMZ_ACME_CONTACT`.

`tls_cert` and `tls_key` in `server.toml` replace the pinned self-signed certificate (the one connections by address get, and whose fingerprint clients pin) with your own PEM files. They apply at the next start; the fingerprint changes with them, so paired clients must pair again.

### `PUT /api/v1/server/certificate` (`server.certificate.set`)

Body `{"cert_pem": "-----BEGIN CERTIFICATE-----…", "key_pem": "-----BEGIN PRIVATE KEY-----…"}`: the chain, leaf first, and its key (PKCS#8, PKCS#1 or SEC1). The server checks that both parse, that the key matches, that the certificate has not expired and that it names at least one DNS name. It then serves the certificate at once and stores it as `<data_dir>/tls/custom-cert.pem` and `custom-key.pem`, mode `0600`. Let's Encrypt stops for the names it covers. Answers `200` with the domain view.

Errors: `400 invalid_certificate`, `400 certificate_expired`, with `error.fields` naming `cert_pem` or `key_pem`.

### `DELETE /api/v1/server/certificate` (`server.certificate.remove`)

Stops using the uploaded certificate; its names go back to Let's Encrypt or the pinned certificate. Idempotent. Answers `200` with the domain view.

### `POST /api/v1/server/certificate/pinned/rotate` (`server.certificate.rotate_pinned`)

The server makes the pinned self-signed certificate once, for its addresses, `127.0.0.1` and `localhost`. It keeps it across restarts and address changes. Pinned clients accept it by fingerprint, so connecting by an address it does not name still works.

Only this operation replaces it. The server makes a new pair for its current addresses and writes it to `<data_dir>/tls/cert.pem` and `key.pem`. New connections get it at once, without a restart. No body. Answers `200` with the domain view; its `fingerprint` is the new pin.

Every client that pinned the old fingerprint must pair or log in again. `omzero server certificate rotate-pinned` updates the CLI profile it ran with. The audit log keeps the old and new fingerprints.

Errors: `409 pinned_certificate_configured` when `tls_cert` and `tls_key` in `server.toml` set the pinned certificate.

## Google sign-in

### `PUT /api/v1/server/sso/google` (`server.google.set`)

Body `{"client_id": "1234-abc.apps.googleusercontent.com", "client_secret": "…"}`. Turns Google sign-in on, or changes its OAuth client. The client must allow `google.redirect_uri` from `GET /api/v1/server/domain`. Answers `200` with the domain view.

Errors: `400 domain_required` without a domain, `400 invalid_google_client` when either value is empty (`error.fields` names `client_id` or `client_secret`), `503 service_starting` or `502 upstream_error` when Keycloak does not answer.

### `DELETE /api/v1/server/sso/google` (`server.google.remove`)

Turns Google sign-in off. Accounts created through Google stay and sign in another way. Idempotent.

## Service hosts

Some services need a host of their own rather than a path under the server's. The registry gives each one:

- with a domain, `https://<prefix>.<domain>` on port 443 and on the main port, with its own Let's Encrypt certificate unless an uploaded one covers it. One DNS record `*.<domain>` covers them all;
- always, a dedicated port on the server's addresses with the pinned certificate: `https://<address>:<port>`.

The server reverse-proxies every request for the host, websockets included, to the service's plain-HTTP `upstream` with the original `Host` and `X-Forwarded-Proto`, `X-Forwarded-Host` and `X-Forwarded-For`. Other headers, cookies and `Authorization` pass through; the service does its own sign-in. The registry is stored in the setting `server.hostnames`.

```json
{"service": "erp", "prefix": "erp", "upstream": "10.0.0.5:8080", "port": 7446,
 "host": "erp.work.example.com", "url": "https://erp.work.example.com",
 "certificate": {"status": "active", "not_after": "2027-03-16T09:12:00+00:00"}}
```

`host` and `certificate` are null without a domain, and `url` is then the dedicated port.

### `GET /api/v1/server/hostnames` (`server.hostnames.list`)

The service hosts, sorted by service.

### `PUT /api/v1/server/hostnames/{service}` (`server.hostnames.set`)

Body `{"prefix": "erp", "upstream": "10.0.0.5:8080", "port": null}`.

- `service`: lowercase letters, digits and dashes.
- `prefix`: one DNS label, not `www` or `api`, unique across services.
- `upstream`: `host:port`, where host is an address, a DNS name or a K3s Service name.
- `port`: the dedicated port, 1024 or above; absent, the lowest free port from 7446 to 7499. A service keeps its port when it is set again. 443, the main port, 7444, 7445 and 7480 are reserved.

Answers `200` with the entry. Errors: `400 invalid_hostname` (`error.fields` names `service`, `prefix`, `upstream` or `port`), `409 hostname_taken` (prefix or port in use by another service).

Server code registers hosts with `register(state, hostname)` and `unregister(state, service)` from `server/src/modules/setup/hostnames.ts`, which do the same.

### `DELETE /api/v1/server/hostnames/{service}` (`server.hostnames.remove`)

Stops serving the service at its host and port. Idempotent; answers `204`.

## Domain services

Core services that need the domain, such as Meetings, plug into the domain flow by implementing `DomainService` and calling `addService` from `server/src/modules/setup/domain.ts` at startup. Setting a domain calls their `check` for extra preflight advice and `enable` in the apply job; removing the domain calls `disable`. They appear in `services` of `GET /api/v1/server/domain`.

## Updates

The server updates itself to the latest release. People read [docs/admin/updates.md](../docs/admin/updates.md); this section is the wire contract. Every operation needs `admin` (`platform:admin`) or local root access and a set-up server (`409 setup_incomplete` before).

Every answer of the server, on every route, carries `x-omz-version: <version>`, the version the daemon runs. HTML pages of the web app also carry `cache-control: no-cache`, so a reload after an update gets the new bundle; its assets have content-hashed names. `GET /healthz` answers `{"ok": true, "version": "0.2.4", …}` without credentials. Clients compare the version with their own: a web tab reloads when it changes, and the desktop app and the CLI say when they are older.

### `GET /api/v1/server/update` (`server.update.status`)

```json
{
  "current": "0.2.4",
  "latest": {"version": "0.2.5", "published_at": "2026-12-20T08:00:00Z", "notes": "### Fixes\n…",
             "notes_url": "https://github.com/couplet-physical-ai/omegastar-zero/releases/tag/v0.2.5"},
  "available": true,
  "installable": true,
  "blocked": null,
  "checked_at": "2026-12-20T09:00:00Z",
  "check_error": null,
  "next_check": "2026-12-20T15:00:00Z",
  "source": "GitHub Releases",
  "self_update": {"supported": true, "reason": null},
  "run": {"id": "0193…", "phase": "downloading", "from": "0.2.4", "to": "0.2.5", "progress": 45, "detail": "downloading 0.2.5",
          "started_at": "2026-12-20T09:01:00Z", "finished_at": null, "outcome": null},
  "settings": {"check": true, "check_every_hours": 6, "auto_install": false, "window": "03:00"}
}
```

| Field | Meaning |
|-------|---------|
| `latest` | What the last check found; null before the first. A failed check keeps it and fills `check_error`. `notes` is the start of the release notes (Markdown, up to 600 characters). |
| `available` | `latest` is newer than `current`. |
| `installable` | `server.update.apply` can install `latest` here. |
| `blocked` | Why not, when `latest` is newer: a new major version, `update.json` says `manual` or a `min_from` above `current`, a line `manual_upgrade` in the notes, or the server does not run from the installer's layout. |
| `source` | `GitHub Releases`, or the `OMZ_RELEASE_BASE` / `OMZ_RELEASE_API` the daemon was given. |
| `self_update` | Whether this server can update itself at all (root, a systemd unit, the installer's layout), and why not. |
| `run` | The update running or last run. `phase`: `downloading` (with `progress` in percent when the size is known), `verifying`, `unpacking`, `restarting`, `health_check`, `rolling_back`, `finished`. `outcome` once finished: `done`, `rolled_back` or `failed`, with the reason in `detail`. |
| `settings` | As `server.update.settings` answers. |

### `POST /api/v1/server/update/check` (`server.update.check`)

Asks the source for the latest release now and answers the status. Audited as `server.update.check` with the version found or the error. The server also checks on its own every `check_every_hours` while `check` is on, and notifies every admin (notification kind `server.update`, link `/settings/server#updates`) once per new version.

### `POST /api/v1/server/update/apply` (`server.update.apply`)

Body optional: `{"version": "0.2.5"}`, the version the caller expects. Checks again, then starts the update in the background and answers `202` with the status, `run.phase` `downloading`. Audited as `server.update.apply`; how it ended is audited when the daemon starts again, as `server.update.done`, `server.update.rolled_back` or `server.update.failed`, with `from`, `to` and `reason`, and every admin is notified.

The update runs in these steps:

1. Download `SHA256SUMS` and `omzero-<target>.tar.gz`, such as `omzero-x86_64-unknown-linux-gnu.tar.gz`, and check the archive's SHA-256.
2. Unpack it to `<root>/versions/<version>+<sha8>/`, regular files and directories only, and run `omzero version` from it.
3. Write `<data_dir>/update/job.json` and start `<unit>-update.service`.
4. That unit points `<root>/current` at the new release and restarts the daemon's unit.
5. It waits up to `OMZ_UPDATE_HEALTH_SECS` (120 by default) for `/healthz` to answer the new version twice in a row.

When the new version does not answer, the unit points `current` back and restarts again. The job ends as `rolled_back`, with the unit's state and last log lines as the reason. It ends as `failed` when the old release does not come back either.

Errors, all `409`: `update_running`, `update_unavailable` (nothing newer, or the check failed), `update_manual` (see `blocked`), `update_unsupported` (see `self_update.reason`), `update_version_changed` (the latest release is not `version`).

Only newer releases of the same major version install. A release's optional `update.json` asset:

```json
{"version": "0.2.5", "min_from": "0.2.3", "manual": false, "notes_url": "https://…"}
```

`manual: true` keeps every server on the installer for this release; `min_from` keeps servers older than it there. A release without `update.json` installs in place when it is a newer minor or patch version.

### `GET /api/v1/server/update/settings` (`server.update.settings`)

`{"check": true, "check_every_hours": 6, "auto_install": false, "window": "03:00"}`.

### `PATCH /api/v1/server/update/settings` (`server.update.settings_set`)

Any of the four fields; the others stay. `check_every_hours` is 1 to 24 (`400 invalid_hours`), `window` is `HH:MM` in the server's local time (`400 invalid_window`); `error.fields` names the field. With `auto_install` on, a newer installable release starts installing in the hour after `window`, at most once a night per version, audited with the actor `system`. Answers `200` with the settings; audited as `server.update.settings`.
