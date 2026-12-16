# Upgrade to v0.2.0

This page takes a server from v0.1.1 to v0.2.0. In v0.2.0 the bundled services (Keycloak, Vaultwarden and Zulip) run on a single-node [K3s](k3s.md) cluster next to the daemon, and the upgrade sets that cluster up. Plan for about half an hour, most of it image downloads. People cannot sign in while the services restart.

## Before you start

**Back up everything.** A full backup is a dump of the database plus `/etc/omegastar-zero`, `/var/lib/omegastar-zero`, the Vaultwarden data and the chat uploads. The database alone is not enough: the two directories hold the configuration, the TLS keys and the services' local secrets.

```sh
pg_dump --format=custom --file=omz-v0.1.1.dump 'postgres://omz:…@db.example.com:5432/omz'
sudo tar -czf omz-v0.1.1-files.tgz /etc/omegastar-zero /var/lib/omegastar-zero
```

**Save the Vaultwarden data and the chat uploads.** Vaultwarden keeps its attachments, Sends and signing key in a volume on the v0.1.1 machine, outside the database. Zulip keeps its uploads and generated settings in another. v0.2.0 starts with new, empty volume claims, so save them now and put them back after the upgrade:

```sh
sudo tar -C /var/lib/containers/storage/volumes/omz-vault-data/_data -czf omz-v0.1.1-vault.tgz .
sudo tar -C /var/lib/containers/storage/volumes/omz-zulip-data/_data -czf omz-v0.1.1-chat.tgz .
```

**Remove the v0.1.1 services** once both archives are saved. v0.2.0 does not touch them, and left running they would serve Keycloak and Zulip a second time on the same database. Run the three lines of the [v0.1.1 uninstall steps](https://github.com/couplet-physical-ai/omegastar-zero/blob/v0.1.1/docs/install.md#uninstall) that remove the containers, the pod `omz-chat` and the volumes `omz-vault-data` and `omz-zulip-data`. Keep the daemon, `/etc/omegastar-zero` and `/var/lib/omegastar-zero`: the upgrade uses them.

**Check the database user.** Tasks and the service modules make a database and a login of their own, so the server's database user now needs `CREATEROLE` and `CREATEDB`. Grant them as a database superuser, for example on the database machine:

```sh
sudo -u postgres psql -c 'ALTER ROLE omz CREATEROLE CREATEDB;'
```

Without them the server still runs. Tasks never starts, and `omzero tasks admin-status` names the missing privilege. v0.2.0 also refuses a database that is not UTF-8 (`database_not_utf8`). A v0.1.1 server that set up fine already has one.

**Let the pods reach the database.** The services now run in pods on the pod network, `10.42.0.0/16` by default, so the database must accept connections from it. A database on the same machine that listens only on `127.0.0.1` is out of their reach. Listen on an address the pods can reach and allow the pod network in `pg_hba.conf`. Allow every database and user: Tasks and the service modules connect with logins and databases of their own, such as `omz_svc_tasks_…` to `omz_tasks`, not only as `omz` to `omz`.

```text
# postgresql.conf
listen_addresses = 'localhost,203.0.113.7'
# pg_hba.conf
host  all  all  10.42.0.0/16  scram-sha-256
```

[K3s](k3s.md#requirements) describes the other way, a relay on the pod bridge.

**Open the ports Meetings need**, if you plan to turn them on: UDP port 10000 for audio and video, and TCP port 3478 when the TURN relay is on. Open them in the machine's firewall and in any router or cloud firewall in front of it. Port 7443, and 443 with a domain, stay as they were.

**Free port 7480 or pick another.** The daemon's internal plain HTTP listener, which modules and engines call, is on `127.0.0.1:7480`. On a v0.1.1 server the running `omzero` daemon already holds it, which is fine: the upgrade restarts it. If any other program holds that port, set another before you upgrade:

```toml
# /etc/omegastar-zero/server.toml
[services]
internal_port = 7580
```

**Clear the v0.1.1 service addresses.** v0.1.1 wrote where it reached its containers into `/etc/omegastar-zero/server.toml`: `url = "http://127.0.0.1:8180/kc"` under `[keycloak]`, `url = "http://127.0.0.1:8280/vault"` under `[vault]` and `url = "http://127.0.0.1:8380"` under `[zulip]`. Nothing listens there on K3s, and v0.2.0 keeps addresses that are already set, so the server would stay in `starting` for good. Delete those three `url` lines (keep the rest of the file); v0.2.0 then looks the addresses up on K3s and saves them:

```sh
sudo cp /etc/omegastar-zero/server.toml /root/server.toml.v0.1.1
sudo sed -i -E '/^url = "http:\/\/127\.0\.0\.1:(8180|8280|8380)/d' /etc/omegastar-zero/server.toml
```

## In an unprivileged LXC container

The installer installs K3s when the machine has none. K3s runs in an unprivileged LXC container once the container and K3s are prepared for it. Do this before you run the installer.

On the Proxmox host, give the container nesting and keyctl, the kernel log and a higher open-file limit (Zulip asks for 1048576), then restart it:

```sh
pct set <id> --features nesting=1,keyctl=1
cat >> /etc/pve/lxc/<id>.conf <<'CONF'
lxc.mount.entry: /dev/kmsg dev/kmsg none defaults,bind,create=file
lxc.prlimit.nofile: 1048576
CONF
pct reboot <id>
```

In the container, give K3s the settings it needs in a user namespace. K3s reads this file when it starts, including the first time:

```yaml
# /etc/rancher/k3s/config.yaml
kubelet-arg:
  - "feature-gates=KubeletInUserNamespace=true"
kube-proxy-arg:
  - "conntrack-max-per-core=0"
  - "conntrack-tcp-timeout-established=0"
  - "conntrack-tcp-timeout-close-wait=0"
```

## Upgrade

Run the v0.2.0 installer on the server, as root:

```sh
sudo -i
npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/download/v0.2.0/omegastar-zero.tgz install --yes
```

It verifies the download, installs single-node K3s if `k3s` is missing, replaces `/usr/local/bin/omzero` and restarts the daemon. On start, the daemon runs the new database migrations. It then applies Keycloak, Vaultwarden and Zulip to the namespace `omz` at the image versions this release pins, and waits until each one is healthy. Follow it with:

```sh
sudo omzero status
sudo omzero server runtime show      # kind k3s, the namespace, each service's health and image, the last rollout
journalctl -u omegastar-zero -f
```

The installer waits two minutes for the server. The first start downloads the service images and usually takes longer, so the installer may end with `error: the server wrote no pairing code … deadline has elapsed`. That is not a failure: the upgrade carries on, and the commands above follow it.

When `sudo omzero status` says `mode: ready` and `sudo omzero server runtime show` reports every service ready, put the saved files into the new volume claims and restart the two services. A restart returns while it is still rolling out, and a second one answers `409 rollout_running` until the first is done, so wait in between:

```sh
sudo k3s kubectl -n omz exec -i deployment/omz-vaultwarden -c vaultwarden -- tar -xzf - -C /data < omz-v0.1.1-vault.tgz
sudo k3s kubectl -n omz exec -i deployment/omz-chat -c zulip -- tar -xzf - -C /data < omz-v0.1.1-chat.tgz
sudo omzero server runtime restart vaultwarden
until sudo omzero --json server runtime show | grep -q '"status": "done"'; do sleep 5; done
sudo omzero server runtime restart zulip
until sudo omzero --json server runtime show | grep -q '"status": "done"'; do sleep 5; done
```

The images are the ones v0.1.1 pinned, so the files fit as they are. Until this step, attachments and uploaded files do not open, and people signed in to Vaultwarden are asked to sign in again.

A server whose K3s is already installed with other settings can say where it is: `--k3s-config <path>` for the credentials file and `--namespace <name>` for the namespace. [K3s](k3s.md) lists every setting.

Upgrade the CLI on your computer with the same `bun add -g` or `npm install -g` command as before.

The desktop app offers the update under **Settings → About**.

## What changes

### Docs

The v0.1 Docs data converts on its own in the background the first time v0.2.0 starts, whether or not the module is on. Every space, page, revision, comment, favorite, recent visit, template and attachment carries over. The work runs in batches and picks up where it stopped if the server restarts. Pages, comments and attachments keep their ids, so old links and notification links keep working. The daemon logs `docs: converted v0.1 data` with the counts, and the audit log has a `docs.v1_converted` entry. A block that the new editor cannot read is repaired, or kept as text in a warning panel, and its page converts anyway.

- Space keys become capital letters and digits: `eng-docs` becomes `ENGDOCS`, with a number added if that key is taken. The old key is recorded, but in v0.2.0 it does not open the space yet: use the new key, which `omzero docs spaces list` shows.
- Spaces open to everyone give everyone edit access, as v0.1 did. In members-only spaces, members and groups with read get `view`, and those with write get `edit`. The creator of each space becomes its admin.
- v0.1 comments become page comments, and the text they quoted is kept with them.
- The v0.1 tables stay in the database, renamed to `omz.docs_v1_*`. v0.3 drops them.
- The Docs module stays on or off as it was.

Scripts that call the Docs API by operation id, through `omzero docs` or MCP, keep working: the v0.1 ids keep their meaning. Raw HTTP callers have new paths; the [changelog](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/CHANGELOG.md) lists them.

### The pinned certificate

The server keeps its self-signed certificate across the upgrade, restarts and address changes, so paired apps and CLI profiles keep working without pairing again. `omzero server certificate rotate-pinned` makes a new one when you want it; every other paired client must then pair again.

### New modules start off

Nothing new runs until an admin turns it on. ERP and Meetings are listed as on in `GET /api/modules`, but run nothing until the books are installed or the server has a domain:

| Module | How to turn it on |
|--------|-------------------|
| Tasks | **Settings → Modules**, or `omzero api PATCH /api/modules/tasks --data '{"enabled": true}'`. The first start downloads the task engine. Needs `CREATEROLE` and `CREATEDB`, as above. |
| Meetings | Needs a domain. `omzero meet enable`, then check the ports with `omzero meet status`. |
| ERP | `omzero erp admin install --data '{"company": {…}}'`. Until then there are no books. |
| Procurement | `omzero modules install procure`. |

### Settings and sign-in

- A domain and Google sign-in can be added, changed or removed after setup. Use `omzero server domain set <domain>` and `omzero server google set --client-id <id>`, or **Settings → Server** in the app.
- People can change their password (`omzero account password`) and, on a server with a domain, sign in with passkeys. An admin who is locked out gets back in from the server: `sudo omzero admin reset-password ada@example.com` gives a temporary password, and `sudo omzero admin clear-passkeys ada@example.com` removes lost passkeys.
- Services get their passwords and keys from K3s Secrets. They no longer appear on a command line.

## After the upgrade

1. Sign in from the app and open a few Docs pages.
2. `omzero docs health` (needs `docs:admin`) shows the Docs counters.
3. Turn on the modules you want, as above.

## Rollback

v0.2.0 changes the database schema, and v0.1.1 refuses to start on a database with migrations it does not know. Going back therefore means restoring the backup from before the upgrade:

1. Stop the daemon and remove the v0.2.0 services: `systemctl stop omegastar-zero`, then `sudo k3s kubectl delete namespace omz`.
2. Restore the database from the dump:

   ```sh
   pg_restore --clean --if-exists --no-owner --dbname='postgres://omz:…@db.example.com:5432/omz' omz-v0.1.1.dump
   ```

3. Put back the files: `sudo tar -xzf omz-v0.1.1-files.tgz -C /`.
4. Install v0.1.1 with its own installer, `https://github.com/couplet-physical-ai/omegastar-zero/releases/download/v0.1.1/omegastar-zero.tgz`, and put back the files you saved: `sudo tar -xzf omz-v0.1.1-vault.tgz -C /var/lib/containers/storage/volumes/omz-vault-data/_data` and the same for `omz-v0.1.1-chat.tgz` in `omz-zulip-data`. Then reboot the machine, so the services start again with those files.

Anything people wrote after the upgrade is lost by a rollback. To keep it, stay on v0.2.0 and fix forward.
