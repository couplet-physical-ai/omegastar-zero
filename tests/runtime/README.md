# Live runtime check

`live.sh` sets the server up for real on podman or K3s, on the machine it runs on. For each runtime it creates a native PostgreSQL database with its own role, runs a daemon, and goes through setup until done. It then checks:

- sign-in with `POST /api/auth/login`;
- the chat realm;
- Keycloak, Vaultwarden and Zulip health at the configured URLs;
- that Zulip reaches the push bouncer;
- `server.runtime.show`;
- that the services recover when the daemon restarts, and on K3s when `k3s.service` restarts;
- that a build with other pinned images rolls out and keeps the data.

It needs sudo, `jq`, `curl`, `openssl`, a native PostgreSQL that `sudo -u postgres psql` reaches, and podman or a K3s node. It never uses containers for PostgreSQL.

```sh
cargo build -p omzero
tests/runtime/live.sh relay 10.42.0.1            # PostgreSQL for pods, when it listens on the loopback only
OMZ_LIVE_DB_HOST=10.42.0.1 tests/runtime/live.sh up podman
OMZ_LIVE_DB_HOST=10.42.0.1 tests/runtime/live.sh up k3s
tests/runtime/live.sh check k3s
tests/runtime/live.sh restart k3s
# a build whose crates/omz-runtime/src/images.rs pins other tags:
tests/runtime/live.sh upgrade k3s /path/to/that/omzero
tests/runtime/live.sh down k3s
tests/runtime/live.sh unrelay
```

Both runtimes can run at once: each has its own port, unit, database and directory. The services use the product's own names (`omz-keycloak`, `omz-chat` and so on), so only one podman setup can run on a machine.

| Variable | Default | Meaning |
|----------|---------|---------|
| `OMZ_LIVE_NAME` | `omz-live` | Prefix of the systemd unit and the CLI profile. |
| `OMZ_LIVE_ROOT` | `/var/lib/omz-live` | Directory of the daemon's binary, `server.toml` and data. |
| `OMZ_LIVE_PORT` | `17443` (podman), `17444` (K3s) | The daemon's port. |
| `OMZ_LIVE_DB` | `omz_live_<runtime>` | Database and role name. |
| `OMZ_LIVE_DB_HOST` | `127.0.0.1` | The database host as the services see it. |
| `OMZ_LIVE_NAMESPACE` | `omz-live` | The K3s namespace. |
| `OMZ_LIVE_INTERNAL_PORT` | `7480` | `[services] internal_port`: the daemon's plain HTTP port for modules and engines. Set it when another server on the machine holds 7480. |
| `OMZ_LIVE_ADDRESS` | the default route's source address | `OMZ_PUBLIC_IP` of the daemon. |
| `OMZ_LIVE_ADMIN_EMAIL` | `admin@example.com` | The first admin. |

The database password and the admin password are made on first use and kept, mode 0700, under `$XDG_STATE_HOME/omz-live/<runtime>`. `down` removes them with everything else: the unit, the services, the volumes or the namespace, the database and its role.
