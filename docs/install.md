# Install

You install the server once on a Linux VM, then pair the desktop app or a browser with it. Setup asks for a database, an optional domain, optional Google sign-in and the first admin account. It takes 10 to 20 minutes, most of it spent downloading container images.

## Requirements

**A server VM**

- Ubuntu 24.04 on x86_64. The installer refuses other systems, because the bundled chat server image exists for x86_64 only.
- At least 8 GB of memory and about 20 GB of free disk for the container images and chat uploads.
- For [Drive](modules/drive.md), once an admin installs it: up to 3 GB more memory (its engine and Tika), and disk for the files, 100 GiB by default. With K3s's default storage the files go on the root disk; see [Drive's storage](modules/drive.md#storage-and-quotas) to put them on a data disk.
- Root access over SSH.
- Node.js, for `npx`. On a fresh Ubuntu 24.04: `sudo apt-get update && sudo apt-get install -y nodejs npm`.
- Outbound HTTPS to GitHub (the release), `quay.io` and `docker.io` (the service images), and `api.ipify.org` (to find the public address). With a domain, also Let's Encrypt.

**A PostgreSQL database that you own**

- PostgreSQL 14 or newer, reachable from the VM and from the K3s pods on it. The bundled services run in pods, which see `127.0.0.1` as themselves, so setup refuses `localhost` and loopback addresses. For a PostgreSQL on the VM itself, make it listen on the VM's own address and allow the pod network `10.42.0.0/16` in `pg_hba.conf`, as [K3s](k3s.md#requirements) shows.
- One empty database with the UTF-8 encoding, and a role that may create schemas in it. The role also needs `CREATEROLE` and `CREATEDB`: Tasks, CRM, Sign and the service modules make a database or a login of their own. Setup runs without them, but the database step warns. The server creates four schemas: `omz` for its own tables, and `keycloak`, `vault` and `zulip` for the bundled services.
- Tasks, CRM and Sign each create a database of their own on the same PostgreSQL server: `<database>_tasks`, `<database>_crm` and `<database>_sign`, each with an `omz_svc_` login role. Each service module creates a schema named after itself in your database, with an `omz_svc_` login role when the role may create roles.
- `max_connections` of at least 60. The daemon and the three services each keep a pool. Setup still runs with fewer, but it shows a warning on the database step.

For example, as a superuser:

```sql
CREATE ROLE omz LOGIN CREATEROLE CREATEDB PASSWORD 'choose-a-long-password';
CREATE DATABASE omz OWNER omz ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0;
```

A cluster created without a locale gives new databases the `SQL_ASCII` encoding, which setup refuses; the `ENCODING` clause above avoids that. Check an existing database with `SELECT pg_encoding_to_char(encoding) FROM pg_database WHERE datname = 'omz';`, which must say `UTF8`.

The connection string is then `postgres://omz:choose-a-long-password@db.example.com:5432/omz`. Make sure `pg_hba.conf` and any firewall in front of the database let the VM and its pods (`10.42.0.0/16`) connect.

**Open ports on the VM**

| Port | When | Why |
|------|------|-----|
| 7443/tcp | Always | The app, the API, MCP and the install page. |
| 443/tcp | With a domain | Browsers, and the Let's Encrypt TLS-ALPN-01 check. |
| One port from 7446 to 7499/tcp | Without a domain, for Drive's sync apps | The Drive host, which `omzero drive sync-get` shows. With a domain it is `drive.<domain>` on 443. |
| 10000/udp | With a domain, while Meetings are on | Meetings' audio and video. Setting a domain turns Meetings on unless you pass `--no-meetings`. |
| 3478/tcp | With Meetings' TURN relay on | The TURN relay, for people on networks that block UDP. It is off by default. |

The server does not listen on port 80. Keycloak, Vaultwarden and Zulip listen on `127.0.0.1` only and are reached through the daemon, so do not open their ports.

## 1. Get the app or the CLI

On your own computer, pick one or both:

- **Desktop app.** Download it from the [releases page](https://github.com/couplet-physical-ai/omegastar-zero/releases). It pins the server's certificate from the pairing code, so a server without a domain works without browser warnings.
- **CLI.** Install `omzero` with Bun or npm:

  ```sh
  bun add -g https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz
  # or
  npm install -g https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz
  ```

  The package downloads the release binary that matches your system the first time it runs.

You can also skip both and finish setup in a browser.

## 2. Install the server

Connect to the VM, become root and run the installer:

```sh
ssh you@your-vm
sudo -i
npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz install
```

The installer asks for confirmation; pass `--yes` to skip the question. It then:

1. installs single-node [K3s](k3s.md) v1.37.4+k3s1 with its own script from `https://get.k3s.io` when `k3s` is missing, and waits for its API;
2. puts the release (the binary, the web app and the progress view) in `/usr/local/lib/omegastar-zero/versions/` and links `/usr/local/bin/omzero` and the web app to it;
3. writes `/etc/omegastar-zero/server.toml` with a fresh setup token and creates the data directory `/var/lib/omegastar-zero`;
4. writes and starts the systemd unit `omegastar-zero.service`, and writes `omegastar-zero-update.service`, the one-shot unit the server uses to [update itself](admin/updates.md).

The bundled services run on K3s. On a node whose K3s is set up with other settings, `--k3s-config <path>` and `--namespace <name>` say where it is; see [K3s](k3s.md).

The daemon starts in setup mode and begins pulling the service images at once. The installer stays in the foreground and prints each step as it changes, followed by a pairing code and a browser link:

```text
Pairing code: OMZ1-eyJ2IjoxLCJoIjpbIjIwMy4wLjExMy43Il0s…
In a browser:  https://203.0.113.7:7443/install#t=…

[running] Download service images 16%: pulling keycloak 12s, docker-zulip 12s, memcached 0s
Waiting for the PostgreSQL connection string: continue in the app with the pairing code above.
```

Options:

| Option | Meaning |
|--------|---------|
| `--public-ip <ip>` | The address clients use, when the VM cannot look it up or sits behind NAT. Stored as `OMZ_PUBLIC_IP` in `/etc/omegastar-zero/env`. |
| `--port <port>` | HTTPS port instead of 7443. |
| `--yes` | Do not ask for confirmation. |
| `--watch` | Install nothing; follow the progress of the server already on this machine. |
| `--no-follow` | Print the pairing code and the browser link, then exit with status 0 instead of following setup. Use it in cloud-init and other provisioning scripts. |

You can close the installer at any time; the daemon keeps going. `sudo omzero pair` prints the pairing code again and `sudo omzero status` shows the service and setup state.

## 3. Pair

The pairing code holds the server's addresses, its port, the setup token and the SHA-256 fingerprint of its certificate. Whoever holds it can finish setup, so treat it like a password.

=== "Desktop app"

    Open the app, choose **I have a pairing code** and paste it. The app tries each address in the code and accepts only the certificate whose fingerprint matches. It then shows the server's progress in a panel that stays visible for the rest of setup.

=== "Browser"

    Open the link the installer printed, `https://<address>:7443/install#t=<token>`. The token sits in the URL fragment, which the browser never sends to the server. Without a domain, the server uses a self-signed certificate and the browser shows a warning that you must accept once; the desktop app avoids it.

    The page follows setup as it runs. When setup waits for you, press **Continue here** to finish it in the same browser.

=== "CLI"

    ```sh
    omzero setup pair 'OMZ1-…'
    omzero setup status --wait
    ```

    `setup pair` saves the server as a profile with the pinned fingerprint and the setup token. `setup status --wait` follows the steps until the server needs input.

![Paste the pairing code](assets/screens/setup-pair.png)

## 4. Connect the database

Paste the connection string. The server connects with a 10 second limit. It checks that the version is 14 or newer and that the role may create schemas. Then it creates the four schemas and runs its migrations. Tasks, CRM and Sign make their own databases later, when their engines start, and a service module makes its schema when it is installed. The server then starts Keycloak, Vaultwarden and Zulip on that database and bootstraps them: the sign-in realm and roles, the shared password vault, and the chat organization.

```sh
omzero setup database 'postgres://omz:…@db.example.com:5432/omz'
```

![Connect PostgreSQL, with the progress panel](assets/screens/setup-database.png)

## 5. Domain (optional)

Without a domain, people reach the server at `https://<address>:7443` and clients pin its self-signed certificate. With a domain:

- the server also listens on port 443 and gets a certificate from Let's Encrypt;
- browsers open it without a warning;
- Google sign-in becomes available.

Before you enter it, point the domain's DNS `A` record at the VM's public address and open port 443. Connections by name get the Let's Encrypt certificate once it is issued; connections by address keep the pinned one.

```sh
omzero setup domain work.example.com
# or
omzero setup domain --skip
```

With a domain, Meetings turns on at `meet.<domain>` when setup completes; `--no-meetings` leaves it off. You can skip the domain now and add it later without reinstalling: see [Domain, certificates and Google sign-in after setup](#domain-certificates-and-google-sign-in-after-setup).

Live editing in Docs takes browser connections only from the server's own address: the public address setup found, or the domain. A browser that comes in another way, such as an SSH tunnel or a proxy with another name, still reads and saves pages. Its editor shows as offline.

## 6. Google sign-in (optional)

Google sign-in needs a domain. Password sign-in stays available either way.

In the [Google Cloud console](https://console.cloud.google.com/):

1. Pick or create a project.
2. Open **APIs & Services → OAuth consent screen** and configure it. Choose *Internal* if everyone signs in with accounts of your own Google Workspace, *External* otherwise.
3. Open **APIs & Services → Credentials → Create credentials → OAuth client ID**.
4. Choose the application type **Web application**.
5. Under **Authorized redirect URIs**, add exactly:

   ```text
   https://<domain>/kc/realms/omz/broker/google/endpoint
   ```

   with your domain in place of `<domain>`, for example `https://work.example.com/kc/realms/omz/broker/google/endpoint`.
6. Create the client and copy its **Client ID** and **Client secret** into the setup screen.

The client ID and secret are all the server needs: it registers Google with Keycloak itself, with the scopes `openid profile email` and the redirect URI above. You do not enable any Google API or set up anything in Keycloak. A **Sign in with Google** button then appears on the sign-in page; it sends people to Google and back through `https://<domain>/kc/…`.

For a trial, a free wildcard DNS name such as `203-0-113-7.sslip.io` works as the domain. It is your address with dashes; it resolves to that address, and Let's Encrypt issues a certificate for it.

```sh
OMZ_GOOGLE_CLIENT_SECRET='…' omzero setup sso --google-client-id '1234-abc.apps.googleusercontent.com'
# or
omzero setup sso --skip
```

Both can be changed after setup with `omzero server domain` and `omzero server google`, below.

An admin can change them there later without running setup again. Add, change or remove the domain after a DNS check, upload a certificate for a private network, or turn Google sign-in on or off. Once the domain is active, the desktop and phone apps offer to switch their saved server from the address to the domain.

## 7. First admin

Enter a name, an email and a password of at least 8 characters. The server creates the account with the `admin` role, a People profile, the chat organization owner and a vault invite. It answers with a session for the app and a personal API key.

```sh
OMZ_PASSWORD='…' omzero setup admin --name 'Ada Example' --email ada@example.com
```

The email is the name you sign in with. It does not have to be a real mailbox: setup configures no outgoing mail, so the server never writes to it.

The CLI saves the key in its profile. Setup is complete, the setup token stops working, and the app opens on People, Connections, Access, Passwords and Chat. Docs ships turned off; an admin turns it on under **Settings → Modules**.

## Sign in later

- **Desktop app and browser:** open the server's URL and sign in with email and password, or with Google when it is set up.
- **CLI:**

  ```sh
  omzero login https://203.0.113.7:7443 --email ada@example.com
  ```

  Give the password with `--password` or `OMZ_PASSWORD`. Without a domain, it shows the server's certificate fingerprint and asks whether to trust it; `--yes` trusts it without asking, and `--fingerprint ab12…` pins one you already know. See [CLI](agents/cli.md).

## Domain, certificates and Google sign-in after setup

Add, change or remove the domain at any time, from your computer with an admin profile or on the VM as root (`sudo omzero server …` needs no sign-in). The server switches without a restart: it starts serving port 443, gets the certificate from Let's Encrypt, and moves sign-in, Vaultwarden, Zulip and Meetings to the domain in the background. The CLI waits until that is done.

1. Point DNS at the server. An `A` record for the domain to the address `omzero server domain show` prints. Add a wildcard `*.<domain>` record as well if services will get hosts of their own, such as `meet.<domain>`.
2. Open TCP port 443 to the internet in the VM's firewall or security group. Let's Encrypt checks the domain on that port.
3. Check, then set:

   ```sh
   omzero server domain check work.example.com
   omzero server domain set work.example.com
   omzero server domain show
   ```

   `check` says what is missing in plain words: no DNS record yet, a record that points somewhere else, port 443 closed. `set` runs the same check first and refuses until it passes; `--skip-checks` sets the domain anyway, for example on a private network with your own certificate. `--no-meetings` leaves Meetings off.

In the app, **Settings → Server** does the same, and its Meetings switch turns Meetings on or off for the domain later. Without a domain the switch stays off.

For a trial without a DNS name of your own, use `<your address with dashes>.sslip.io`, for example `203-0-113-7.sslip.io`: it resolves to that address and Let's Encrypt issues certificates for it. `check` suggests the name for your server.

Apps and the CLI paired by address move to the domain on their own once its certificate is issued.

```sh
omzero server domain remove      # back to https://<address>:7443; turn Google sign-in off first
```

Connections by address keep the pinned certificate throughout, and its fingerprint never changes.

**A new pinned certificate.** Restarts and new addresses keep the pinned certificate, so paired apps keep working. To replace it, for example after its key leaked:

```sh
omzero server certificate rotate-pinned
```

The server uses the new certificate at once. The command prints the new fingerprint and updates its own CLI profile. Desktop apps, phones and other CLI profiles that pinned the old one must pair or log in again.

**Your own certificate.** On a private network, or with a certificate from your company's authority, upload it instead of using Let's Encrypt. It is served for the DNS names it covers (wildcards included); Let's Encrypt stops for those names.

```sh
omzero server certificate set --cert fullchain.pem --key privkey.pem
omzero server certificate remove
```

The server checks that the key matches, that the certificate has not expired and that it names at least one DNS name, and uses it at once. To use your own ACME server instead of Let's Encrypt, set `[acme] directory = "https://…/directory"` in `/etc/omegastar-zero/server.toml`, then restart. Add `ca_root = "/path/to/root.pem"` when that server's certificate is not publicly trusted. `tls_cert` and `tls_key` in the same file replace the pinned self-signed certificate with your own files at the next start; paired clients must pair again, as its fingerprint changes.

**Google sign-in.** It needs the domain. `omzero server domain show` prints the redirect URI to add to the Google OAuth client (section 6), then:

```sh
OMZ_GOOGLE_CLIENT_SECRET='…' omzero server google set --client-id '1234-abc.apps.googleusercontent.com'
omzero server google remove
```

The same operations are in the API (`contract/server-api.md`) and in MCP as `server_domain_check`, `server_domain_set` and so on, so an agent can do all of this.

## Upgrade

From v0.2.4 on, an admin updates the server from **Settings → Server → Updates** with **Update now**, and open apps follow; see [Updates](admin/updates.md). The installer is still how to move to a new major version or to a release marked for a manual upgrade, and how a server before v0.2.4 gets to v0.2.4.

Run the installer again on the VM:

```sh
sudo -i
npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz install --yes
```

It lays out the new release next to the old one and points `/usr/local/bin/omzero` at it. When the release changed it restarts the service.

It then waits up to 2 minutes for the server to answer as the new release, as an update from the app does. `OMZ_UPDATE_HEALTH_SECS` in the installer's environment changes the limit. If the server does not answer, the installer shows the service's state and last log lines and exits with status 1; go back as [Rolling back by hand](admin/updates.md#rolling-back-by-hand) says. Run on the release the server already runs, it says so and changes nothing. A server that was set up before has no pairing code to wait for, so the installer ends there.

The npm package keeps the downloaded build in `~/.cache/omegastar-zero/bin/<version>/` and, on every run, checks it against the release's `SHA256SUMS`, so a rebuilt release is downloaded again. `install --refresh` downloads it again regardless. The daemon runs new migrations as it starts. Your configuration, data directory and database stay as they are.

Upgrade the CLI on your computer with `omzero self-update`, or with the same `bun add -g` or `npm install -g` command as before. The desktop app checks the releases page itself every 6 hours. **Settings → About → Update now** downloads and installs a new version and restarts the app. The app also says so when its server runs a newer version. The update is signed, and the app installs only what the project's update key signed.

## Back up

Back up the database. Docs keeps uploaded files in it by default (the `docs.blob_store` setting is `pg`), so they
come with it. If an admin sets it to `fs`, new uploads go to `docs-blobs` in the data directory
(`/var/lib/omegastar-zero/docs-blobs`); add that directory to your backup set. Files uploaded before the change stay where they were.

```sh
omzero api PUT /api/v1/platform/settings/docs.blob_store --data '{"value": "fs"}'
```

Drive's files are on its own volumes, outside the database: back them up with `omzero services backup --id drive`, or copy the volume directories. See [Drive backups](modules/drive.md#backups).

## Uninstall

On the VM:

```sh
sudo omzero uninstall
```

It lists what it would remove and removes nothing. Copy what you want to keep first: it names the backup folders that hold files. Then:

```sh
sudo omzero uninstall --yes
```

It removes from the VM:

- the server, its update unit, and its service modules' units and files;
- the K3s namespace, with its services, volumes and images, and the K3s settings the installer added. A K3s that stays turns its Traefik and service load balancer back on at its next restart;
- the installer's cache, `/etc/omegastar-zero` and `/var/lib/omegastar-zero`.

In the database it drops what the server made, and the database itself stays:

- the schemas `omz`, `keycloak`, `vault` and `zulip`, and each service module's schema;
- the engines' databases, such as `<database>_tasks`, and the roles made for the modules.

- `--keep-database` leaves the database as it is.
- `--k3s` also removes K3s, with the uninstall script its installer left.

A step that fails is reported at the end, and the others still run. Fix the cause and run it again: what is already gone is skipped.

On your computer, `omzero profile remove <name>` forgets the server, and `~/.config/omegastar-zero/profiles.toml` holds every saved profile.

## Reinstall or move a server

Setup takes an empty database only. A database that already holds a server that finished setup belongs to that server, with its people, passwords and the bundled services' accounts. Setup refuses it with the error `database_in_use`.

To start over, uninstall as above, drop the schemas with the SQL there, then install again.

To reinstall a server and keep its data, on the same VM or a new one:

1. Copy `/etc/omegastar-zero` and `/var/lib/omegastar-zero` from the old install. `server.toml` holds the connection string and the passwords of the bundled services. The data directory holds their other secrets and the TLS material.
2. Put both directories back, then run the installer. It finds the connection string, so it skips setup and starts the server on its database.
3. In a new namespace, the services answer at new addresses. Delete `[keycloak] url`, `[vault] url`, `[zulip] url` and `[runtime] keycloak_health_url` from `server.toml` and restart the daemon, so it looks them up again, as [K3s](k3s.md#how-the-daemon-reaches-the-services) describes.

Chat uploads and Vaultwarden's files are not in the database. They live on the K3s volumes `omz-zulip-data` and `omz-vault-data`, which `local-path` keeps under `/var/lib/rancher/k3s/storage`, so a new VM starts without them. A server whose address changed makes a new pinned certificate, so pair the apps and the CLI again.

## Troubleshooting

**Where are the logs?** `journalctl -u omegastar-zero -f` shows the daemon's. For a service, run `omzero server runtime logs keycloak` or `sudo k3s kubectl -n omz logs deployment/omz-keycloak`. `sudo omzero status` gives a summary.

**The installer says the system is not supported.** Use Ubuntu 24.04 on x86_64. ARM VMs do not work.

**The app says none of the server's addresses answered.** Port 7443 is closed, or the VM's public address differs from the one in the code. Open the port, or reinstall with `--public-ip`.

**I lost the pairing code.** Run `sudo omzero pair` on the VM. It is also in `/var/lib/omegastar-zero/pairing.txt` until setup completes.

**The database step fails.** The error code names the problem:

| Code | Fix |
|------|-----|
| `invalid_database_url` | Use the form `postgres://user:password@host:5432/database`. |
| `database_in_use` | The database holds a server that finished setup. Give setup an empty database, or keep that server as [Reinstall or move a server](#reinstall-or-move-a-server) describes. |
| `database_on_loopback` | Give an address the K3s pods reach, not `localhost` or `127.0.0.1`. For a PostgreSQL on the VM, make it listen on the VM's own address and allow `10.42.0.0/16` in `pg_hba.conf`; see [K3s](k3s.md#requirements). |
| `database_unreachable` | Check the host, port, password, `pg_hba.conf` and firewalls between the VM and the database. |
| `database_no_create` | Grant the role `CREATE` on the database, or make it the owner. |
| `database_too_old` | Use PostgreSQL 14 or newer. |
| `database_not_utf8` | Create the database with `ENCODING 'UTF8'`, as shown under the requirements, and give setup its connection string. |

**A step failed.** Its detail holds the error. Fix the cause, then press **Retry** next to the step in the app.

On the server, `sudo omzero setup retry zulip` does the same for the step with that id. `omzero setup status --json` lists the ids. From a machine paired with `omzero setup pair`, `omzero setup retry zulip` works without sudo. Running `sudo omzero install` again retries every failed step too.

**Image downloads are slow.** The chat image is close to 1 GB. Three images download at a time, and the step names each running download with its seconds so far. Each service starts once the database is connected and its own images are in, so Keycloak does not wait for the chat image. One image that keeps counting for many minutes usually means the VM cannot reach `docker.io` or `quay.io`.

**The certificate for the domain does not arrive.** Run `omzero server domain check <domain>`. It compares the DNS records with the server's addresses, tests port 443 and says what to fix. `omzero server domain show` has the error Let's Encrypt gave. The server retries on its own; until the certificate is issued, it keeps answering with the pinned one.

**Google sign-in fails with a redirect error.** The redirect URI in the Google console must match `https://<domain>/kc/realms/omz/broker/google/endpoint` exactly, including the scheme and without a trailing slash.
