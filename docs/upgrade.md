# Upgrade

**From v0.2.4 on, update from Settings → Server → Updates.** The server checks for new releases every 6 hours and tells admins. **Update now** downloads the release, checks it against `SHA256SUMS` and switches to it. It restarts the server and rolls back by itself if the new version does not start. Open browser tabs reload, the desktop app offers its own update, and `omzero self-update` updates the CLI. See [Updates](admin/updates.md).

The installer below is for getting to v0.2.4, for a new major version, and for a release marked for a manual upgrade.

## v0.3.0 to v0.3.1

v0.3.1 fixes the problems found in v0.3.0; the [changelog](../CHANGELOG.md#v031) lists each one. The update is not marked manual, so a v0.3.0 server installs it itself. Back up first, then update from Settings → Server → Updates → Update now, or run:

```sh
omzero server update check
omzero server update apply
```

There is no manual step, and no data or setting changes shape. Update the desktop and iPhone apps along with the server.

## v0.2.5 to v0.3.1

A v0.2.5 server updates straight to v0.3.1 from Settings → Server → Updates or with `omzero server update apply`. Read [v0.2.5 to v0.3.0](#v025-to-v030) first: everything in it applies, including the step for a server with a very large audit log, and v0.3.1 adds only the fixes above.

## v0.2.5 to v0.3.0

v0.3.0 is the first release after v0.2.5. The server, the `omzero` CLI and the MCP server now run in TypeScript on Bun. The release adds Drive, Expenses, a CRM, several assignees per task, NDA and MNDA in Sign, an audit log for admins and an optional Google-only sign-in lock. The [changelog](changelog.md) has the details. The API, the database, the files, the configuration and the pinned certificate stay, and v0.2.5 apps, CLIs and MCP clients keep working.

The update is not marked manual, so a v0.2.5 server installs v0.3.0 itself. Back up first, then update from Settings → Server → Updates → Update now, or run:

```sh
omzero server update check
omzero server update apply    # follows the update through the restart; exits non-zero if it rolled back
```

There is no manual step: the database upgrades on the first start.

A server with a very large audit log needs one step first. The first start of v0.3.0 indexes the audit log before it answers, and v0.2.5 rolls the update back when the new release does not answer within 2 minutes. In our test, 5 million audit entries took 18 seconds. Count the entries in the server's database with `SELECT count(*) FROM omz.audit_log;`. Above about 10 million, give the start more time before you update, then restart v0.2.5 so it reads the setting:

```sh
sudo systemctl edit omegastar-zero    # add: [Service] and Environment=OMZ_UPDATE_HEALTH_SECS=600
sudo systemctl restart omegastar-zero
```

### What changes on its own

- Restarts: the switch from v0.2.5 refuses no connection. While v0.2.5 checks the new build, the new release takes over its listening sockets, and new connections wait in them until the new server answers. In our tests from v0.2.5 they waited up to about 3 seconds. While a browser holds an event stream open, v0.2.5 takes up to 10 more seconds to stop, and new connections wait that long. Later restarts and updates keep the sockets too. For this, a server run as a root service from a versioned release writes the systemd drop-in `/etc/systemd/system/omegastar-zero.service.d/50-listen-store.conf`. The bundled services keep running through the update: their pods are not restarted or changed.
- Updates: an update whose unit died before it recorded the outcome no longer stays stuck. The server ends the job at its next start or within two minutes.
- Messages: CLI help and error texts and the server's log lines read differently. Status codes, error codes and exit codes stay, apart from the cases the changelog lists under Other differences. Scripts that match log text may need a change. The changelog's v0.3.0 Messages and Other differences have the details.
- Outbound HTTPS: the CLI and the server check certificates against the system's root certificates, plus the file `SSL_CERT_FILE` names and `NODE_EXTRA_CA_CERTS`. A private CA that only the operating system's own verifier trusted may need `NODE_EXTRA_CA_CERTS`. Proxies come only from `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` and `NO_PROXY`.
- Module authors: server modules are written in TypeScript. The `rust` kind and the Rust module template are gone; service modules, plugins and config APIs work as before.
- Config APIs: as the server starts, each config API's permissions, `x.<slug>:read`, `x.<slug>:write` and `x.<slug>:admin`, become Access roles that admins can grant to roles and people. Nothing is granted on its own, so access stays as it was: admins reach every API.
- Desktop and iPhone apps: plugin pages open only in the v0.3.0 apps; the v0.2.5 apps load the page's code from the wrong place and show an error. Update the apps along with the server.
- Procurement: as the server starts, an add-on that is turned on is updated to `omz-procure:0.2.5` (digest `sha256:8ade2870cd17f84e92a1b6083389bc196a8fe896641ef93386ae4e4bed69848a`). This is the update `omzero modules update procure` makes, and it pulls the new image. The new image's pages fit a phone screen. Nothing to run. An add-on that is turned off is not updated at start.
- Drive arrives on but not installed. No engine runs and no image is pulled until an admin installs it, and Drive operations answer `404 drive_not_installed` until then.
- Members get Drive: on the first start the built-in `member` role gains `drive:read`, `drive:write` and `drive:share_public`.
- Members also get `expenses:read` and `expenses:write`.
- Member and Guest defaults: each module's defaults are given once, at its first install. The modules the server had on v0.2.5 keep the grants v0.2.5 listed, and the first v0.3.0 start adds none. Drive, Expenses, CRM and the audit log are new, so members get their defaults. A permission an admin takes away from Member or Guest stays away after a restart or an update; v0.2.5 set every default again at each start.
- Tasks: existing assignees become a list of one; nothing is copied or lost. The task engine keeps the first assignee, so its own history, filters and webhooks work as before.
- People: deleting a person takes an optional `receiver` for their Drive files (see [Deleting people](modules/people.md#their-drive-files)). The change is additive, so older apps, CLIs and MCP clients keep working. They see the new tools and commands once they fetch the API description again, which the CLI does within an hour, or at once with `--refresh`. The new tools are `drive_*`, `expenses_*`, `crm_*`, `sign_nda_*`, `sign_waiting_list`, `audit_list`, `access_google_lock_*` and `tasks_assignee_*`, with matching `omzero` commands.
- API keys made on v0.2.5 keep exactly the permissions they had, less any their owner has lost since. So they cannot reach modules added in v0.3.0 (CRM, Drive, Expenses, the audit log). Make a new key to reach modules added later.
- API keys scoped to the Member or Guest role made before the update still hold nothing, as on v0.2.5. Make a new key, which holds the role's permissions. Keys with the `admin` scope are the exception to the line above. As on v0.2.5, such a key reaches every module, the new ones too, while its owner is an admin. Settings → My API keys marks such a key, and its Reconnect button makes a new key with your current permissions. `omzero --json keys list` and the MCP keys_list tool show the same as `cannot_reach`. Keys made on v0.3.0 by Connect an agent or omzero login follow your permissions.
- CRM arrives on but not installed, like Drive. No engine runs and no image is pulled until an admin installs it (see CRM below), and CRM operations answer `503 crm_unavailable` until then. Members get `crm:read` and `crm:write`; admins get `crm:admin`.
- The Google-only sign-in lock arrives off; nothing changes for sign-in until an admin turns it on (see [Google-only sign-in](#google-only-sign-in-optional) below).
- A service module named `crm`, `drive`, `expenses` or `audit` stays exactly as it was. The built-in module of that name stays out of the server, its pages, permissions and API until that service module is removed. Then the built-in module arrives without a restart, with none of the old module's roles or grants; it gets the default grants a new server gives it.
- Service module permissions: the update grants nothing. Permissions that v0.2.5 dropped at a restart stay dropped, such as the `member` role's `<id>:read` of an installed service module. The roles page showed them that way before the update. Grant them again in Access. From now on a restart or a module update keeps a service module's grants, and one an admin takes away stays away. A module's role defaults are given once, when it is first installed.

The daemon runs these migrations as it starts:

| Migration | Module | What it adds |
|-----------|--------|--------------|
| 1001 | Core | `omz.audit_log.xact`: the transaction that wrote each audit entry, so readers take entries in commit order. |
| 11001 | Services | `omz.services_modules.events_position`: where each module's events go on, as a position in that commit order. |
| 12001 | Tasks | `omz.tasks_assignees`: several assignees for a task, in order. |
| 17001 | Sign | `omz.sign_nda_documents`, `omz.sign_nda_seeded` and `omz.sign_nda_sent`: the NDA and MNDA wording an admin edits, and what was sent with it. |
| 18000 | Drive | The `omz.drive_*` tables: the people the file engine knows, download links, upload sessions, comments, hand-overs and notices sent. |
| 18001 | Drive | `omz.drive_live_files` and `omz.drive_live_updates`: the rooms of files open for live editing. |
| 18002 | Drive | Pending hand-overs: a deleted person's files that wait for an admin to assign or discard them. |
| 19000 | Expenses | `omz.expenses_items`, `omz.expenses_receipts` and `omz.expenses_categories`. |

### What to set up

Drive, when you want it. Give the server a domain first if people will use the desktop or phone sync apps. Decide where the files go: with K3s's default storage they land on the root disk. Then install it:

```sh
omzero drive admin install --data '{"size_gib": 200}'
omzero drive admin status      # phase: installed, ready: true, sync_url
```

[Drive](modules/drive.md#storage-and-quotas) explains storage classes, quotas and backups.

Expenses receipt reading, when you want it. It stays off until an admin sets an API key under Expenses > Settings; without it, people type the fields and receipts still attach. See [Expenses](modules/expenses.md).

### CRM

CRM keeps companies, people, deals on a stage board, and notes on any of them. The engine is [Twenty](https://github.com/twentyhq/twenty), an open-source CRM that runs inside the cluster from its unmodified image. Nobody signs in to Twenty directly: people use the app's CRM section, and agents use MCP and `omzero crm`.

The update adds CRM on but not installed. Nothing starts and no image is pulled until an admin installs it, so the update restarts nothing. Until then CRM operations answer `503 crm_unavailable` and `omzero crm status` says `off`.

Install it when you want it, from the CRM page as an admin or from a terminal (`crm.admin_install`):

```sh
omzero crm admin install
omzero crm status      # state: installing, then ready
```

Once installed, CRM runs one more pod with three containers: the Twenty server, its worker and Redis. It uses about 1.6 GB of RAM when idle and up to about 2.6 GB while it installs, since its first start migrates its database. Plan for about 2.5 GB more RAM on the server. Its records go in a new database on the server's PostgreSQL, `<server database>_crm`, and its files in the volume `omz-crm-data`.

To stop it, `omzero crm admin remove` (`crm.admin_remove`) removes the pod and keeps the database and the volume, so installing again brings the records back. `omzero crm admin purge --data '{"confirm": "crm"}'` (`crm.admin_purge`) deletes the CRM and its records for good. Turning the module off, under Settings → Modules or with `omzero api PATCH /api/modules/crm --data '{"enabled": false}'`, hides CRM from the app, MCP and the CLI. See [CRM](modules/crm.md).

### Google-only sign-in (optional)

The new **Only allow Google sign-in** switch is off after the update, and nothing changes until an admin turns it on. With it on:

- A visitor who is not signed in goes straight to Google's sign-in page. The server shows nothing of its own first: no sign-in page, no app, no page title.
- Only Google Workspace accounts of the email domains you list get in, with an address Google has verified. Everyone else sees a short refusal page with a link back to Google's account chooser. The server checks the domain itself; it does not rely on Google alone.
- A person who already has an account and signs in with Google for the first time keeps that account, when the Google address is the account's email. A new person in an allowed domain gets an account at their first sign-in, with the member role.
- API keys and tokens keep working, so the CLI, MCP clients, connected agents and the desktop and phone apps stay signed in. Their browser sign-in goes through Google.
- Calls without a key or session get a bare `401`.
- Public share links, NDA signing pages for people outside and meeting guest links stop working while the lock is on.
- Every page of the server and of its services on their own addresses asks for Google first, and shows nothing of itself before. The password apps keep their own sign-in; chat is used in the app.

The lock needs a server domain; a server reached by its IP address cannot turn it on. To turn it on:

1. In the Google Cloud console, under Google Auth Platform, set the audience to **Internal** if all your people are in one Google Workspace. Google then stops other accounts itself, before the server's own check.
2. Create an OAuth client of type **Web application**. Add the authorized redirect URI that Settings → Server shows under Google sign-in: `https://<your domain>/kc/realms/omz/broker/google/endpoint`.
3. Under Settings → Server → Google sign-in, paste the client ID and secret.
4. Under **Only allow Google sign-in**, enter the allowed email domains and press **Test Google sign-in**. Sign in with a Google Workspace account of one of them.
5. Turn on the switch. Every other browser session signs out; API keys keep working.

Update the desktop and iPhone apps to v0.3.0 before you turn the lock on. An older app that is signed out cannot sign in to a locked server: it shows Cannot reach the server. Apps that are already signed in keep working. The CLI and MCP have the same: `omzero access google lock get`, `set` and `test`. Locked out? Turn it off as root on the server:

```sh
sudo omzero server google-lock-off
```

The audit log records every on, off and refused sign-in.

### After the update

```sh
omzero --version                  # omzero 0.3.0
omzero server update status       # current 0.3.0, last run 0.2.5 to 0.3.0: done
sudo omzero status                # mode: ready, the same fingerprint as before
systemctl show omegastar-zero -p FileDescriptorStoreMax   # FileDescriptorStoreMax=64
```

`/healthz` answers 200 with `"version":"0.3.0"`. Sign in once and open a document, a chat and a task from before the update.

### Rollback

If v0.3.0 does not answer within 120 seconds, the update unit switches back to v0.2.5 by itself. To go back by hand:

```sh
sudo ln -sfn "$(readlink /usr/local/lib/omegastar-zero/previous)" /usr/local/lib/omegastar-zero/current.new
sudo mv -T /usr/local/lib/omegastar-zero/current.new /usr/local/lib/omegastar-zero/current
sudo systemctl restart omegastar-zero
```

v0.2.5 runs on a database with v0.3.0's migrations, since it skips migrations it does not know. It leaves the tables v0.3.0 added alone. Service modules get each people and group event once across the rollback and the update back. After a rollback and an update back within a few minutes, Passwords and adding people can fail for up to about 5 minutes, then recover by themselves.

API keys after a rollback: keys from before the update work as they did. Keys made on v0.3.0 and scoped to Member or Guest open nothing on v0.2.5. Keys made on v0.3.0 by Connect an agent or `omzero login` hold only what their owner held when they were made, and stop following the owner. Make keys again on v0.2.5 if you stay on it.

After a rollback to v0.2.5 and an update back, members no longer have Drive, Expenses and CRM. An admin grants them again in Access, with a role that holds them, given to the people or groups who need it.

## v0.2.3 to v0.2.4

v0.2.4 brings updates from the app and deletes for everything people create. The configuration, the data and the pinned certificate stay. This is the last upgrade that needs the installer: from v0.2.4 on, **Settings → Server → Updates** does it.

Back up first, as for any upgrade:

```sh
pg_dump --format=custom --file=omz-v0.2.3.dump 'postgres://omz:…@db.example.com:5432/omz'
sudo tar -czf omz-v0.2.3-files.tgz /etc/omegastar-zero /var/lib/omegastar-zero
```

Then run the installer on the server, once:

```sh
sudo -i
npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/download/v0.2.4/omegastar-zero.tgz install --yes
omzero --version              # omzero 0.2.4
omzero status                 # mode: ready, the same fingerprint as before
omzero server update status   # version 0.2.4, latest 0.2.4 (up to date)
```

In our test runs from v0.2.2 the installer finished in under 5 seconds, and the server was ready a few seconds later with every service up.

**From v0.2.0, v0.2.1 or v0.2.2.** The same command takes the server straight to v0.2.4; migrations add up. Read the sections below for what each step in between changes and sets up.

### What changes on its own

- Releases: the installer now keeps each release in `/usr/local/lib/omegastar-zero/versions/`, with `current` and `previous` links. `/usr/local/bin/omzero` and the web app point through `current`. It also writes `omegastar-zero-update.service`, the one-shot unit the server starts to switch, restart and roll back.
- Procurement: a server with the add-on moves it to `omz-procure:0.2.4` as it starts, and pulls the new image. It brings deletes for queues, request types, vendor sites and the other records people create. Nothing to run; `omzero modules get procure` shows the new version.
- Passwords: deactivating a person now disables their Vaultwarden account, and deleting a person deletes it. v0.2.3 and earlier left it as it was. Making someone active again enables it again.
- Open browser tabs: from now on they reload by themselves when the server's version changes.

### From now on

Updates come from **Settings → Server → Updates**:

- The server checks GitHub Releases every 6 hours and tells admins when a new version is out. **Check now** looks at once.
- After you click **Update now** and confirm, the server downloads the release, checks it against `SHA256SUMS`, switches and restarts. The page shows each step, and open tabs reload to the new version. In our tests it took about 6 seconds.
- When the new version does not answer within 2 minutes, the server goes back to the one before by itself. The page says the update was rolled back and why.
- `omzero server update status`, `check` and `apply` do the same from a terminal, and `omzero self-update` updates the CLI on your own machine.
- A mirror or an air-gapped copy of the release works through `OMZ_RELEASE_BASE`, set with `sudo systemctl edit omegastar-zero`. See [Updates](admin/updates.md).

A release marked for a manual upgrade, or a new major version, still uses the installer. The Updates page says so.

## v0.2.2 to v0.2.3

v0.2.3 adds deleting people. The configuration, the data and the pinned certificate stay, and no service image changes.

Back up first, as for any upgrade:

```sh
pg_dump --format=custom --file=omz-v0.2.2.dump 'postgres://omz:…@db.example.com:5432/omz'
sudo tar -czf omz-v0.2.2-files.tgz /etc/omegastar-zero /var/lib/omegastar-zero
```

Then run the installer on the server:

```sh
sudo -i
npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/download/v0.2.3/omegastar-zero.tgz install --yes
omzero --version              # omzero 0.2.3
omzero status                 # mode: ready, the same fingerprint as before
```

The daemon runs the new migration as it starts: 8023 changes Docs' references to people so a delete keeps pages and comments and blanks their author.

**From v0.2.0 or v0.2.1.** The same command takes a v0.2.0 or v0.2.1 server straight to v0.2.3; migrations add up. Read [v0.2.1 to v0.2.2](#v021-to-v022) for what that step changes and sets up. From v0.2.0, read [v0.2.0 to v0.2.1](#v020-to-v021) too.

### What's new

- People → **Delete person…**: on a profile and in a person's row menu in the directory, and for deactivated people under **Show inactive**. Type the person's name or email to confirm. Their account and their chat and vault accounts go, with their emails, invite links, photo and team places; what they made stays and shows **Deleted user** as its author. You cannot delete yourself or the last active admin. Agents use `omzero people delete <person>` or the `people_delete` MCP tool. See [Deleting people](modules/people.md#deleting-people).

## v0.2.1 to v0.2.2

v0.2.2 adds Sign, invite links and more than one email per person, puts every form on one shared form, and fixes restarts, the installer's output and ERP image moves. The configuration, the data and the pinned certificate stay. The upgrade itself takes seconds: no service image changes, so nothing is downloaded and the running pods carry on.

Back up first, as for any upgrade:

```sh
pg_dump --format=custom --file=omz-v0.2.1.dump 'postgres://omz:…@db.example.com:5432/omz'
sudo tar -czf omz-v0.2.1-files.tgz /etc/omegastar-zero /var/lib/omegastar-zero
```

Then run the installer on the server:

```sh
sudo -i
npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/download/v0.2.2/omegastar-zero.tgz install --yes
omzero --version              # omzero 0.2.2
omzero status                 # mode: ready, the same fingerprint as before
omzero server runtime show    # rollout status: done
```

It replaces the binary, restarts the service and exits with no pairing code to wait for. The daemon runs the new migrations as it starts. In our test runs it took 6 seconds, and every service was ready again within 10.

**From v0.2.0.** A v0.2.0 server goes straight to v0.2.2 with the same command; migrations add up, so nothing from v0.2.1 is skipped. On the way, the installer turns off K3s's Traefik, as v0.2.1 does. It prints `Restarting K3s without Traefik and its load balancer, which hold ports 80 and 443` and `Released Traefik's leftover service`, and takes about 15 seconds. An installed ERP moves to `omz-erp:16.63.0-3`. Proxmox and the default sidebar are set up as [v0.2.0 to v0.2.1](#v020-to-v021) says.

### What changes on its own

- Restarts: `omzero server runtime restart`, `reconcile` and setup say a service is done only once its new pod is ready and the old one is gone. Before, a restart could report done while the old pod still answered. Follow one with `omzero server runtime show`: `rollout.status` stays `running` until then.
- ERP: when a release pins a new ERP image, the server pulls it while the old pod still runs, then migrates once, in the new pod. A failed migration keeps the old image recorded, so the next start tries again.
- Installer: the leftover Traefik service is released with its own line, `Released Traefik's leftover service`, instead of kubectl's `service/traefik patched`.
- People: everyone who exists already counts as joined, keeps their email as the primary one and signs in as before.
- Forms: what people type is kept as a draft in the tab, checked on the page, and a refused save shows the server's reason on its field. Nothing to turn on.

### What to set up

**Sign.** The module is on, but nothing runs until an admin installs it. Installing downloads the Documenso image and makes the engine's database and a signing account for everyone, in the background:

```sh
omzero sign admin install
omzero sign admin status      # phase: installed, health: ready, public_url
```

The database user needs `CREATEROLE CREATEDB`, as for Tasks and the ERP. Recipients open their links on the Sign host:

- With a domain, the Sign host is `https://sign.<domain>`, with a Let's Encrypt certificate like the other service hosts. The name must resolve to the server: a wildcard `*.<domain>` record covers it.
- Without a domain, the Sign host is the server's address on a port of its own (7446 to 7499), with the pinned certificate. Open that port to recipients outside your network.
- Behind a port forward or a proxy, give the address recipients reach: `omzero sign admin reconfigure --data '{"public_url": "https://sign.example.com:8446"}'`.

Completed documents carry a digital signature from a self-signed certificate made on install. To sign with one from a certificate authority instead: `omzero sign admin certificate-set --data "{\"p12_base64\": \"$(base64 -w0 signing.p12)\", \"passphrase\": \"…\"}"`. Email is optional: the default distribution hands you each recipient's link to send yourself. See [Sign](modules/sign.md).

**Invite links.** Nothing to set up. Under **People → Add person**, First sign-in now offers **Invite link**, and it is the default. The new person gets one link, `https://<server>/join/<token>`, that works once and asks them to choose their own password. From the CLI:

```sh
omzero people create --data '{"name": "Lin Example", "email": "lin@example.com", "roles": ["member"]}'   # answers invite_link
omzero people invite lin@example.com --expires-in-days 14                                            # a new link; the old one stops
```

Without a domain the link uses the server's address, so the person needs to reach it. **A password I share** still works as before.

**More than one email.** Nothing to set up. Admins, and each person for themself, add emails under the profile's **Emails** (or **Edit my profile**). Every email signs in with the same password, and **Make primary** chooses the one notifications, the ERP and Sign use. From the CLI:

```sh
omzero people email add lin@example.com --data '{"email": "lin@home.example"}'
omzero people email primary lin@example.com lin@home.example
```

## v0.2.0 to v0.2.1

v0.2.1 fixes what upgrades and fresh installs of v0.2.0 ran into, and adds the Proxmox module and a sidebar that admins and people arrange. The configuration, the data and the pinned certificate stay. It takes a few minutes; an installed ERP also downloads its new image.

Back up first, as for any upgrade:

```sh
pg_dump --format=custom --file=omz-v0.2.0.dump 'postgres://omz:…@db.example.com:5432/omz'
sudo tar -czf omz-v0.2.0-files.tgz /etc/omegastar-zero /var/lib/omegastar-zero
```

Then run the installer on the server:

```sh
sudo -i
npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/download/v0.2.1/omegastar-zero.tgz install --yes
omzero status                 # mode: ready, the same fingerprint as before
omzero server runtime show    # rollout status: done
```

It replaces the binary, restarts the service and exits; a server that was set up before has no pairing code to wait for. The daemon runs the new migrations as it starts.

### K3s without Traefik

When the v0.2.0 installer put K3s on the machine, K3s also ran its bundled Traefik. Traefik's load balancer took ports 80 and 443 ahead of the server, so a domain never got its Let's Encrypt certificate. The installer now writes `/etc/rancher/k3s/config.yaml.d/50-omegastar-zero.yaml`, which turns Traefik and the load balancer off, and restarts K3s once; it prints `Restarting K3s without Traefik and its load balancer`. The running pods carry on. Afterwards `k3s kubectl get pods -A | grep traefik` lists nothing.

### What changes on its own

- ERP: an installed ERP moves to the image `omz-erp:16.63.0-3` when the server starts: it pulls the image, recreates the processes and migrates the books. `omzero erp admin status` names the image. The person with the email `admin@example.com` can now use the ERP.
- Docs: a v0.1 space key opens its space again, for example `omzero docs space get eng-docs`, and an old `/app/docs/<key>` link resolves to the space's first page.
- Restarts: `omzero server runtime restart` asked for while another rollout runs waits its turn instead of answering `409 rollout_running`; `omzero server runtime show` lists it under `rollout.queued`.

### What to set up

**Proxmox.** The module starts off. Turn it on, then make an enroll command:

```sh
omzero api PATCH /api/modules/proxmox --data '{"enabled": true}'
omzero proxmox enroll-code --address 10.0.0.5    # the address the Proxmox nodes reach this server at
```

Run the `curl … | bash` line it prints as root on one node of each cluster and on each standalone host. The nodes reach the server on port 7443, and the server reaches each node on port 8006. `omzero proxmox host list` then shows the cluster with status `ok`. See [Proxmox](modules/proxmox.md).

**Sidebar.** Admins choose the default sidebar under **Settings → Default sidebar**, or:

```sh
omzero ui sidebar default put --data '{"pinned": ["tasks", "chat", "docs", "proxmox"], "more": ["erp", "meet"]}'
```

Until then everyone sees Tasks, Chat and Docs pinned. People arrange their own under **Settings → Sidebar**, and a personal layout beats the default. See [Sidebar](modules/sidebar.md).

## v0.1.1 to v0.2.0

This page takes a server from v0.1.1 to v0.2.0. In v0.2.0 the bundled services (Keycloak, Vaultwarden and Zulip) run on a single-node [K3s](k3s.md) cluster next to the daemon, and the upgrade sets that cluster up. Plan for about half an hour, most of it image downloads. People cannot sign in while the services restart.

### Before you start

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


### In an unprivileged LXC container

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

### Upgrade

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

The installer does not wait for the services: the server was set up before, so it ends once the daemon runs the new version. The first start downloads the service images and takes a while; the commands above follow it.

Wait until `sudo omzero status` says `mode: ready` and `sudo omzero server runtime show` reports every service ready. Then put the saved files into the new volume claims and restart the two services. A restart runs in the background; the second waits for the first and then runs:

```sh
sudo k3s kubectl -n omz exec -i deployment/omz-vaultwarden -c vaultwarden -- tar -xzf - -C /data < omz-v0.1.1-vault.tgz
sudo k3s kubectl -n omz exec -i deployment/omz-chat -c zulip -- tar -xzf - -C /data < omz-v0.1.1-chat.tgz
sudo omzero server runtime restart vaultwarden
sudo omzero server runtime restart zulip
```

`sudo omzero server runtime show` reports the rollout as `done` once both have run.

The images are the ones v0.1.1 pinned, so the files fit as they are. Until this step, attachments and uploaded files do not open, and people signed in to Vaultwarden are asked to sign in again.

A server whose K3s is already installed with other settings can say where it is: `--k3s-config <path>` for the credentials file and `--namespace <name>` for the namespace. [K3s](k3s.md) lists every setting.

Upgrade the CLI on your computer with the same `bun add -g` or `npm install -g` command as before.

The desktop app offers the update under **Settings → About**.

### What changes

#### Docs

The v0.1 Docs data converts on its own in the background the first time v0.2.0 starts, whether or not the module is on. Every space, page, revision, comment, favorite, recent visit, template and attachment carries over. The work runs in batches and picks up where it stopped if the server restarts. Pages, comments and attachments keep their ids, so old links and notification links keep working. The daemon logs `docs: converted v0.1 data` with the counts, and the audit log has a `docs.v1_converted` entry. A block that the new editor cannot read is repaired, or kept as text in a warning panel, and its page converts anyway.

- Space keys become capital letters and digits: `eng-docs` becomes `ENGDOCS`, with a number added if that key is taken. The old key still opens the space, in links, the API and `omzero docs`; `omzero docs spaces list` shows the new one.
- Spaces open to everyone give everyone edit access, as v0.1 did. In members-only spaces, members and groups with read get `view`, and those with write get `edit`. The creator of each space becomes its admin.
- v0.1 comments become page comments, and the text they quoted is kept with them.
- The v0.1 tables stay in the database, renamed to `omz.docs_v1_*`. v0.3 drops them.
- The Docs module stays on or off as it was.

Scripts that call the Docs API by operation id, through `omzero docs` or MCP, keep working: the v0.1 ids keep their meaning. Raw HTTP callers have new paths; the [changelog](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/CHANGELOG.md) lists them.

#### The pinned certificate

The server keeps its self-signed certificate across the upgrade, restarts and address changes, so paired apps and CLI profiles keep working without pairing again. `omzero server certificate rotate-pinned` makes a new one when you want it; every other paired client must then pair again.

#### New modules start off

Nothing new runs until an admin turns it on. ERP and Meetings are listed as on in `GET /api/modules`, but run nothing until the books are installed or the server has a domain:

| Module | How to turn it on |
|--------|-------------------|
| Tasks | **Settings → Modules**, or `omzero api PATCH /api/modules/tasks --data '{"enabled": true}'`. The first start downloads the task engine. Needs `CREATEROLE` and `CREATEDB`, as above. |
| Meetings | Needs a domain. `omzero meet enable`, then check the ports with `omzero meet status`. |
| ERP | `omzero erp admin install --data '{"company": {…}}'`. Until then there are no books. |
| Procurement | `omzero modules install procure`. |

#### Settings and sign-in

- A domain and Google sign-in can be added, changed or removed after setup. Use `omzero server domain set <domain>` and `omzero server google set --client-id <id>`, or **Settings → Server** in the app.
- People can change their password (`omzero account password`) and, on a server with a domain, sign in with passkeys. An admin who is locked out gets back in from the server: `sudo omzero admin reset-password ada@example.com` gives a temporary password, and `sudo omzero admin clear-passkeys ada@example.com` removes lost passkeys.
- Services get their passwords and keys from K3s Secrets. They no longer appear on a command line.

### After the upgrade

1. Sign in from the app and open a few Docs pages.
2. `omzero docs health` (needs `docs:admin`) shows the Docs counters.
3. Turn on the modules you want, as above.

### Rollback

v0.2.0 changes the database schema, and v0.1.1 refuses to start on a database with migrations it does not know. Going back therefore means restoring the backup from before the upgrade:

1. Stop the daemon and remove the v0.2.0 services: `systemctl stop omegastar-zero`, then `sudo k3s kubectl delete namespace omz`.
2. Restore the database from the dump:

   ```sh
   pg_restore --clean --if-exists --no-owner --dbname='postgres://omz:…@db.example.com:5432/omz' omz-v0.1.1.dump
   ```

3. Put back the files: `sudo tar -xzf omz-v0.1.1-files.tgz -C /`.
4. Install v0.1.1 with its own installer, `https://github.com/couplet-physical-ai/omegastar-zero/releases/download/v0.1.1/omegastar-zero.tgz`, and put back the files you saved: `sudo tar -xzf omz-v0.1.1-vault.tgz -C /var/lib/containers/storage/volumes/omz-vault-data/_data` and the same for `omz-v0.1.1-chat.tgz` in `omz-zulip-data`. Then reboot the machine, so the services start again with those files.

Anything people wrote after the upgrade is lost by a rollback. To keep it, stay on v0.2.0 and fix forward.
