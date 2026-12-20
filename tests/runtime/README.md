# Live runtime check

`live.sh` sets the server up for real on K3s, on the node it runs on. It creates a native PostgreSQL database with its own role, runs a daemon, and goes through setup until done. It then checks:

- sign-in with `POST /api/auth/login`;
- the chat realm;
- Keycloak, Vaultwarden and Zulip health at the configured URLs;
- that Zulip reaches the push bouncer;
- `server.runtime.show`;
- that the services recover when the daemon and `k3s.service` restart;
- that a build with other pinned images rolls out and keeps the data.

It needs sudo, `jq`, `curl`, `openssl`, a native PostgreSQL that `sudo -u postgres psql` reaches, and a K3s node. It never uses containers for PostgreSQL.

```sh
(cd server && bun install --frozen-lockfile && bun build/compile.ts --target "$(uname -m)-unknown-linux-gnu")
tests/runtime/live.sh relay 10.42.0.1            # PostgreSQL for pods, when it listens on the loopback only
OMZ_LIVE_DB_HOST=10.42.0.1 tests/runtime/live.sh up
tests/runtime/live.sh check
tests/runtime/live.sh restart
# a build whose server/src/lib/runtime/images.ts pins other tags:
tests/runtime/live.sh upgrade /path/to/that/omzero
tests/runtime/live.sh down
tests/runtime/live.sh unrelay
```

The test has its own port, unit, database, directory and namespace, so it runs beside a real server on the same node.

| Variable | Default | Meaning |
|----------|---------|---------|
| `OMZ_LIVE_NAME` | `omz-live` | Prefix of the systemd unit and the CLI profile. |
| `OMZ_LIVE_ROOT` | `/var/lib/omz-live` | Directory of the daemon's binary, `server.toml` and data. |
| `OMZ_LIVE_PORT` | `17444` | The daemon's port. |
| `OMZ_LIVE_DB` | `omz_live_k3s` | Database and role name. |
| `OMZ_LIVE_DB_HOST` | `OMZ_LIVE_ADDRESS` | The database host as the services see it. Setup refuses a loopback address. |
| `OMZ_LIVE_NAMESPACE` | `omz-live` | The K3s namespace. |
| `OMZ_LIVE_INTERNAL_PORT` | `7480` | `[services] internal_port`: the daemon's plain HTTP port for modules and engines. Set it when another server on the machine holds 7480. |
| `OMZ_LIVE_ADDRESS` | the default route's source address | `OMZ_PUBLIC_IP` of the daemon. |
| `OMZ_LIVE_ADMIN_EMAIL` | `admin@example.com` | The first admin. |

The database password and the admin password are made on first use and kept, mode 0700, under `$XDG_STATE_HOME/omz-live/k3s`. `down` removes them with everything else: the unit, the namespace, the database and its role.
