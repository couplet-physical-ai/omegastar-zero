# End-to-end tests

Two suites check a real server the way people and agents use it:

- `run.sh` finishes setup with the `omzero setup` commands, then checks every module over the HTTP API, the `omzero` CLI and MCP, as an admin, a member and an agent. It prints PASS or FAIL per module.
- `ui.spec.ts` is a Playwright suite for the main flows of the web app, with an admin and a member in two browsers. It runs the setup wizard too when the server is still in setup mode.
- `passkey/run.sh` checks passkeys, passwords and recovery against a local server and Keycloak with a software authenticator; see [passkey/README.md](passkey/README.md).

Both talk to your own server and your own PostgreSQL.

## Before you start

1. A Linux machine (a VM is fine) with port 7443 open to you, and the release installed on it:

   ```sh
   omzero install --yes
   ```

2. A PostgreSQL database the server can reach, as a connection string such as `postgres://work:secret@db.example.com:5432/work`. Use an empty database: setup creates its own schemas.
3. On your own machine: `omzero` (the same version as the server), `curl`, `jq` and `openssl`. For the UI suite also [Bun](https://bun.sh).

## Run the API, CLI and MCP checks

```sh
OMZ_E2E_SSH=ubuntu@203.0.113.10 tests/e2e/run.sh 203.0.113.10 'postgres://work:secret@db.example.com:5432/work'
```

The script reads the server's pairing code over `ssh` with `sudo omzero pair`, unless you pass it in `OMZ_E2E_PAIRING_CODE`. On a server that is set up already, the script signs in as the admin and goes straight to the checks.

| Variable | Meaning | Default |
|----------|---------|---------|
| `OMZERO` | The `omzero` binary | `omzero` on `PATH` |
| `OMZ_E2E_PAIRING_CODE` | Pairing code the server printed | read over ssh |
| `OMZ_E2E_SSH` | `user@host` that may run `sudo omzero pair` | `root@<server>` |
| `OMZ_E2E_ADMIN_EMAIL` | First admin's email | `admin@example.com` |
| `OMZ_E2E_ADMIN_PASSWORD` | First admin's password | made up once and kept in `.state/admin-password` |
| `OMZ_E2E_ADMIN_NAME` | First admin's name | `Ada Example` |
| `OMZ_E2E_UPSTREAM` | Public HTTP echo service for the Connections checks | `https://httpbin.org` |
| `OMZ_E2E_PLUGIN` | A built plugin bundle (`.tar.gz`) to register, such as `examples/tasks-board` | none, plugin checks skipped |
| `OMZ_E2E_SERVICE` | A service module manifest to install and check: the hello-service manifest with a `runtime.binary` the server has (see below) | none, service checks skipped |
| `OMZ_E2E_KEEP_SERVICE` | Leave the service module installed at the end | removed with its data |
| `OMZ_E2E_PORT` | HTTPS port | `7443` |
| `OMZ_E2E_STATE` | Where the run keeps its profiles and passwords | `tests/e2e/.state` |

The run keeps its `omzero` profiles in the state directory, so it never changes your own. Every run makes its own people, roles and records with a run number in their names, so you can run it again against the same server.

## Service modules

With `OMZ_E2E_SERVICE` the run also installs the [Hello service](../../examples/hello-service/README.md) with `omzero modules install`. It checks the service's operations over the API, the CLI and MCP, and the caller the service sees in each case (`user`, `api_key`, `agent`). A member who lacks `hello:greet` must get 403, and the person greeted must get a notification. Then it checks events, switching the module off and on, an update, and that its data stays after a remove and goes with `--purge`. The server runs it as one executable under systemd. Build it for the server, copy it there, and point a copy of the manifest at it:

```sh
(cd examples/hello-service && bun install && HELLO_TARGET=bun-linux-x64 bun run build)
scp examples/hello-service/dist/hello-service ubuntu@203.0.113.10:
ssh ubuntu@203.0.113.10 'sudo install -m 0755 hello-service /opt/hello-service'
mkdir -p tests/e2e/.state
jq '.runtime = {"binary": "/opt/hello-service", "port": 3000, "health": "/healthz"}' \
  examples/hello-service/omz-module.json >tests/e2e/.state/hello-service.json
OMZ_E2E_SERVICE=tests/e2e/.state/hello-service.json tests/e2e/run.sh 203.0.113.10 'postgres://…'
```

## Run the UI suite

```sh
cd tests/e2e
bun install
bunx playwright install chromium
OMZ_E2E_URL=https://203.0.113.10:7443 \
OMZ_E2E_ADMIN_EMAIL=admin@example.com \
OMZ_E2E_ADMIN_PASSWORD="$(cat .state/admin-password)" \
bunx playwright test
```

On a server in setup mode, also set `OMZ_E2E_PAIRING_CODE` and `OMZ_E2E_DSN`, and the first test walks through the setup wizard. `OMZ_E2E_SHOTS=<dir>` saves a screenshot of each main screen. The admin's vault keeps the master password `OMZ_E2E_ADMIN_MASTER` (the admin password followed by `-vault` unless you set it), so later runs can unlock it.

The browser skips certificate checks because the server's certificate is self-signed until you give it a domain; `run.sh` compares the certificate with the pinned fingerprint before it trusts the server.
