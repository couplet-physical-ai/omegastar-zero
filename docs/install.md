# Install

You install the server once on a Linux VM, then pair the desktop app or a browser with it. Setup asks for a database, an optional domain, optional Google sign-in and the first admin account. It takes 10 to 20 minutes, most of it spent downloading container images.

## Requirements

**A server VM**

- Ubuntu 24.04 on x86_64. The installer refuses other systems, because the bundled chat server image exists for x86_64 only.
- At least 8 GB of memory and about 20 GB of free disk for the container images and chat uploads.
- Root access over SSH.
- Node.js, for `npx`. On a fresh Ubuntu 24.04: `sudo apt-get update && sudo apt-get install -y nodejs npm`.
- Outbound HTTPS to GitHub (the release), `quay.io` and `docker.io` (the service images), and `api.ipify.org` (to find the public address). With a domain, also Let's Encrypt.

**A PostgreSQL database that you own**

- PostgreSQL 14 or newer, reachable from the VM.
- One empty database and a role that may create schemas in it. The server creates four schemas: `omz` for its own tables, and `keycloak`, `vault` and `zulip` for the bundled services. Nothing is written outside them.
- `max_connections` of at least 60. The daemon and the three services each keep a pool. Setup still runs with fewer, but it shows a warning on the database step.

For example, as a superuser:

```sql
CREATE ROLE omz LOGIN PASSWORD 'choose-a-long-password';
CREATE DATABASE omz OWNER omz;
```

The connection string is then `postgres://omz:choose-a-long-password@db.example.com:5432/omz`. Make sure `pg_hba.conf` and any firewall in front of the database let the VM connect.

**Open ports on the VM**

| Port | When | Why |
|------|------|-----|
| 7443/tcp | Always | The app, the API, MCP and the install page. |
| 443/tcp | With a domain | Browsers, and the Let's Encrypt TLS-ALPN-01 check. |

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

1. installs podman with `apt-get` when it is missing, and enables `podman.socket` and `podman-restart.service`;
2. copies the binary to `/usr/local/bin/omzero`;
3. writes `/etc/omegastar-zero/server.toml` with a fresh setup token and creates the data directory `/var/lib/omegastar-zero`;
4. writes and starts the systemd unit `omegastar-zero.service`.

The daemon starts in setup mode and begins pulling the service images at once. The installer stays in the foreground and prints each step as it changes, followed by a pairing code and a browser link:

```text
Pairing code: OMZ1-eyJ2IjoxLCJoIjpbIjIwMy4wLjExMy43Il0s…
In a browser:  https://203.0.113.7:7443/install#t=…

[running] Download service images 12%: docker-zulip 120 of 974 MB
Waiting for the PostgreSQL connection string: continue in the app with the pairing code above.
```

Options:

| Option | Meaning |
|--------|---------|
| `--public-ip <ip>` | The address clients use, when the VM cannot look it up or sits behind NAT. Stored as `OMZ_PUBLIC_IP` in `/etc/omegastar-zero/env`. |
| `--port <port>` | HTTPS port instead of 7443. |
| `--yes` | Do not ask for confirmation. |
| `--watch` | Install nothing; follow the progress of the server already on this machine. |

You can close the installer at any time; the daemon keeps going. `sudo omzero pair` prints the pairing code again and `sudo omzero status` shows the service and setup state.

## 3. Pair

The pairing code holds the server's addresses, its port, the setup token and the SHA-256 fingerprint of its certificate. Whoever holds it can finish setup, so treat it like a password.

=== "Desktop app"

    Open the app, choose **I have a pairing code** and paste it. The app tries each address in the code and accepts only the certificate whose fingerprint matches. It then shows the server's progress in a panel that stays visible for the rest of setup.

=== "Browser"

    Open the link the installer printed, `https://<address>:7443/install#t=<token>`. The token sits in the URL fragment, which the browser never sends to the server. Without a domain, the server uses a self-signed certificate and the browser shows a warning that you must accept once; the desktop app avoids it.

=== "CLI"

    ```sh
    omzero setup pair 'OMZ1-…'
    omzero setup status --wait
    ```

    `setup pair` saves the server as a profile with the pinned fingerprint and the setup token. `setup status --wait` follows the steps until the server needs input.

![Paste the pairing code](assets/screens/setup-pair.png)

## 4. Connect the database

Paste the connection string. The server connects with a 10 second limit, checks that the version is 14 or newer and that the role may create schemas, creates the four schemas and runs its migrations. It then starts Keycloak, Vaultwarden and Zulip on that database and bootstraps them: the sign-in realm and roles, the shared password vault, and the chat organization.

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

Setup is the place to choose the domain and Google sign-in. **Settings → Server** in the app shows both afterwards.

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

## Upgrade

Run the installer again on the VM:

```sh
sudo -i
npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz install --yes
```

It replaces `/usr/local/bin/omzero` when the release changed and restarts the service. The npm package keeps the downloaded build in `~/.cache/omegastar-zero/bin/<version>/` and, on every run, checks it against the release's `SHA256SUMS`, so a rebuilt release is downloaded again. `install --refresh` downloads it again regardless. The daemon runs new migrations as it starts. Your configuration, data directory and database stay as they are.

Upgrade the CLI on your computer with the same `bun add -g` or `npm install -g` command as before. The desktop app checks the releases page itself: **Settings → About** says when a new version is out, downloads and installs it, and restarts the app. The update is signed, and the app installs only what the project's update key signed.

## Back up

Back up the database. Docs keeps uploaded files in it by default (the `docs.blob_store` setting is `pg`), so they
come with it. If an admin sets it to `fs`, new uploads go to `docs-blobs` in the data directory
(`/var/lib/omegastar-zero/docs-blobs`); add that directory to your backup set. Files uploaded before the change stay where they were.

```sh
omzero api PUT /api/v1/platform/settings/docs.blob_store --data '{"value": "fs"}'
```

## Uninstall

On the VM, as root:

```sh
systemctl disable --now omegastar-zero.service
podman rm -f omz-keycloak omz-vaultwarden omz-zulip omz-zulip-redis omz-zulip-memcached omz-zulip-rabbitmq
podman pod rm -f omz-chat
podman volume rm omz-vault-data omz-zulip-data
rm -f /etc/systemd/system/omegastar-zero.service /usr/local/bin/omzero
rm -rf /etc/omegastar-zero /var/lib/omegastar-zero
systemctl daemon-reload
```

The volume `omz-zulip-data` holds chat uploads, and `/var/lib/omegastar-zero` holds the TLS material and the local secrets of the bundled services. Everything else lives in your database. To remove it too:

```sql
DROP SCHEMA omz, keycloak, vault, zulip CASCADE;
```

On your computer, `omzero profile remove <name>` forgets the server, and `~/.config/omegastar-zero/profiles.toml` holds every saved profile.

## Troubleshooting

**Where are the logs?** `journalctl -u omegastar-zero -f` for the daemon, `podman logs omz-keycloak` (or another container name) for a service, and `sudo omzero status` for a summary.

**The installer says the system is not supported.** Use Ubuntu 24.04 on x86_64. ARM VMs do not work.

**The app says none of the server's addresses answered.** Port 7443 is closed, or the VM's public address differs from the one in the code. Open the port, or reinstall with `--public-ip`.

**I lost the pairing code.** Run `sudo omzero pair` on the VM. It is also in `/var/lib/omegastar-zero/pairing.txt` until setup completes.

**The database step fails.** The error code names the problem:

| Code | Fix |
|------|-----|
| `invalid_database_url` | Use the form `postgres://user:password@host:5432/database`. |
| `database_unreachable` | Check the host, port, password, `pg_hba.conf` and firewalls between the VM and the database. |
| `database_no_create` | Grant the role `CREATE` on the database, or make it the owner. |
| `database_too_old` | Use PostgreSQL 14 or newer. |

**A step failed.** Its detail holds the error. Fix the cause, then press **Retry** next to the step in the app, or run `omzero api POST /api/setup/retry --data '{"step": "zulip"}'` with the step id.

**Image downloads are slow.** The chat image is close to 1 GB. The progress moves with the bytes downloaded; a step that sits still for a long time usually means the VM cannot reach `docker.io` or `quay.io`.

**The certificate for the domain does not arrive.** Check that the domain resolves to the VM's public address and that port 443 is reachable from the internet. Until the certificate is issued, the server keeps answering with the pinned one.

**Google sign-in fails with a redirect error.** The redirect URI in the Google console must match `https://<domain>/kc/realms/omz/broker/google/endpoint` exactly, including the scheme and without a trailing slash.
