# Updates

From v0.2.4 on, a server updates itself from **Settings → Server → Updates**, and everything connected to it follows. Open browser tabs reload to the new web app. The desktop app offers its own update, and `omzero` says when it is older than the server. Admins no longer need SSH and `npx` for a plain code release.

The installer is still how you set up a server. It is also how you move to a new major version, or to a release marked for a manual upgrade (see [What the server will not install](#what-the-server-will-not-install)).

## How it works

Every 6 hours the server asks GitHub Releases for the latest release of `couplet-physical-ai/omegastar-zero`. When that release is newer, every admin gets a notification, once per version. A line at the top of the app says it too: *Omegastar Zero 0.2.5 is available; this server runs 0.2.4.* **Not now** hides the line until the next version.

**Settings → Server → Updates** has:

| Row | What it holds |
|-----|---------------|
| This server | The version it runs. |
| Latest release | Its version, its state (*Up to date*, *Update available* or *Needs the installer*) and when it was published. |
| Why not here | Why the server cannot install it, when it cannot. |
| Release notes | The start of the notes, and a link to all of them. |
| Last checked | When, when the next check runs, and where releases come from. |
| Check for updates | Off, or every 1 to 24 hours. 6 hours by default. |
| Install updates automatically | Off by default. When on, an allowed newer release installs in the hour after the maintenance window. |
| Maintenance window | 03:00 by default, in the server's local time. Each version is tried at most once a night. |

**Check now** asks at once. **Update now** installs the latest release, after a confirmation.

### What Update now does

1. Downloading. The server checks for the latest release again. It then downloads `SHA256SUMS` and the archive for its platform, such as `omzero-x86_64-unknown-linux-gnu.tar.gz`, and shows the percentage.
2. Verifying. The archive's SHA-256 must be the one `SHA256SUMS` lists, or the update stops here.
3. Unpacking. The archive goes into a new directory next to the running release: the `omzero` executable, the web app and the install progress view. Links, and files outside the archive's own directory, are refused. The new `omzero version` must answer with the release's version.
4. Restarting. The server hands over to its update unit. That unit points `current` at the new release and restarts the server's systemd unit. Open apps lose the connection for a few seconds.
5. Waiting for the new version to start. The new server must answer `/healthz` as the new version twice in a row, within 2 minutes. Its database migrations run as it starts, as after the installer.
6. Done, or rolled back.

When the new server does not answer in time, the update unit points `current` back at the release before and restarts it. It records why, for example:

```text
it did not answer as 0.2.5 within 120 s (last: connection refused); the service was activating/auto-restart,
result exit-code, exit status 1, restarted 4 times; last log: …
```

The bundled services on K3s are left alone; the new server reconciles them on start only when the release pins new images, as it always does. The group follows every step through the restart, and the admin's page reloads itself when the new version answers. Admins are notified of how every update ended.

The audit log records:

| Action | When |
|--------|------|
| `server.update.check` | A check, with the version found or the error. |
| `server.update.apply` | An update starts. |
| `server.update.done`, `server.update.rolled_back`, `server.update.failed` | How it ended, with both versions and the reason. |
| `server.update.settings` | A settings change. |

Automatic checks and installs are recorded with the actor `system`.

### What the server will not install

Update now installs only a release that is:

- newer than the running version, since a server never moves back by itself;
- of the same major version, such as `0.2.x` to `0.3.y`;
- not marked for a manual upgrade in its `update.json`, or with a line `manual_upgrade` in its notes;
- allowed from this version: when `update.json` names `min_from`, the running version is that or newer.

Otherwise **Latest release** says *Needs the installer*, and **Why not here** says why. Follow [Upgrade](../upgrade.md) for that release.

The server also cannot update itself when it does not run from the installer's layout. It must run as root, under a systemd unit, from `/usr/local/lib/omegastar-zero/versions/<release>/omzero`. **Why not here** names what is missing.

## On the server

The installer lays every release out under `/usr/local/lib/omegastar-zero`:

```text
/usr/local/lib/omegastar-zero/
  versions/
    0.2.4+1a2b3c4d/       omzero, omzero-tui, web/
    0.2.5+5e6f7a8b/       omzero, omzero-tui, web/
  current  -> versions/0.2.5+5e6f7a8b
  previous -> versions/0.2.4+1a2b3c4d
/usr/local/bin/omzero               -> /usr/local/lib/omegastar-zero/current/omzero
/usr/local/bin/omzero-tui           -> /usr/local/lib/omegastar-zero/current/omzero-tui
/usr/local/share/omegastar-zero/web -> /usr/local/lib/omegastar-zero/current/web
```

A release directory is named by its version and the start of its executable's SHA-256. Switching releases is one rename of the `current` link, so the executable, the web app and the progress view always change together. After a successful update, only `current` and `previous` are kept.

The daemon cannot restart itself and then watch the result, so a one-shot unit does that part: `omegastar-zero-update.service`, which the installer writes next to `omegastar-zero.service`. It runs `omzero update-finish --job /var/lib/omegastar-zero/update/job.json`. Nothing starts it at boot; only the daemon does. The daemon already runs as root, so that needs no sudoers entry and no polkit rule. The unit lives outside the daemon's process, so the restart does not end it. Its job file (mode `0600`) holds the two releases, the unit and the step the update is at.

### From the command line

As root on the server (local root access), or from any computer with an admin profile:

```sh
omzero server update status          # version, latest release, last update, settings
omzero server update check           # look now
omzero server update apply           # install the latest release and follow it until it runs or rolls back
omzero server update apply --version 0.2.5 --no-wait
omzero server update settings        # how often it checks, automatic installs, the window
omzero server update settings set --check-every-hours 12 --auto-install on --window 04:00
omzero server update settings set --check off
```

`apply` prints each step and waits through the restart. It exits non-zero when the update rolled back or failed.

Agents have the same operations as MCP tools: `server_update_status`, `server_update_check`, `server_update_apply`, `server_update_settings` and `server_update_settings_set`. They need the `admin` permission (`platform:admin`).

### Air-gapped servers and mirrors

Set these in the server's environment with a systemd drop-in, then restart the server: it reads them when it starts, so `update check` sees them only after the restart. `sudo systemctl edit omegastar-zero` opens an editor for the drop-in; without one:

```sh
sudo mkdir -p /etc/systemd/system/omegastar-zero.service.d
printf '[Service]\nEnvironment=OMZ_RELEASE_BASE=https://mirror.example.com/omz/v0.3.0\n' |
  sudo tee /etc/systemd/system/omegastar-zero.service.d/70-release.conf
sudo systemctl daemon-reload
sudo systemctl restart omegastar-zero
```

| Variable | What it does |
|----------|--------------|
| `OMZ_RELEASE_BASE` | A directory of one release's assets instead of GitHub, `https://…` or `file:///…`. The npm installer reads the same variable. It holds `SHA256SUMS`, the `omzero-<target>.tar.gz` archives, and `update.json` or `latest.json`, which name the version. Copy a GitHub release's assets into it as they are. |
| `OMZ_RELEASE_API` | Another latest-release API in GitHub's format, such as a GitHub Enterprise mirror. |
| `OMZ_UPDATE_HEALTH_SECS` | How long a new release gets to start: 10 to 1800 seconds, 120 by default. |

### An update that stopped halfway

The update unit can be killed before it writes how the update ended. `kill -9`, the out-of-memory killer or a reboot during the switch, the health check or a rollback can do it. v0.3.0 and later notice this: when the update unit no longer runs, the server ends the job. If the new release runs, the update is done. Otherwise `current` points back at the release that runs, the update counts as failed and `apply` works again.

A v0.2.5 server does not. Its update status stays at "restarting", "health_check" or "rolling_back", and `omzero server update apply` answers `409 update_running` until the job is finished. Start the update unit by hand; it finishes the job, rolling back if the new release does not answer:

```sh
sudo systemctl start omegastar-zero-update.service
```

### Rolling back by hand

The previous release stays on disk. To run it again:

```sh
cd /usr/local/lib/omegastar-zero
left=$(readlink current)
sudo ln -sfn "$(readlink previous)" current.new
sudo mv -T current.new current
sudo systemctl restart omegastar-zero
```

`current` and `previous` then name the same release. `omzero server update status` shows the release that runs on its `version` line, and its `update` line still shows the last update until the next one. The release you left stays under `versions/` until the next update ends, which removes it. To free its space now, once the server answers:

```sh
sudo rm -rf "/usr/local/lib/omegastar-zero/$left"
```

An older release starts on a database a newer one migrated: it skips the migrations it does not know, as an automatic rollback does. A release whose database changes an older release cannot run on is marked for a manual upgrade.

## The apps follow the server

### Browser tabs

Every answer of the server carries its version in the header `x-omz-version`. Each open tab also asks `/healthz` every minute, when it comes back into view, and every two seconds while the server restarts.

When the version changes, the tab shows *Omegastar Zero was updated, reloading…* and reloads to the new web app. Form drafts are kept in the tab's session storage, so they survive the reload. A tab whose web app is older than the server reloads at once, so it never talks to an API newer than it knows.

### Desktop app

The desktop app checks for a new version at start and every 6 hours. **Update now**, in **Settings → About** and in the command palette, downloads and installs it and relaunches the app.

When its server runs a newer version, the app says so at the top, with **Update now**: *The server runs Omegastar Zero 0.2.5; this app is 0.2.4. Update the app to match.* The app update appears once the release's macOS build is published.

### The CLI

`omzero self-update` replaces the `omzero` on your computer with the latest release's for your platform. It checks the download against the release's `SHA256SUMS` and runs it once first. `omzero self-update --check` only says whether one is out.

When a server answers with a newer version than the CLI, the CLI prints one line on standard error:

```text
note: the server runs 0.2.5 and this omzero is 0.2.4; update it with `omzero self-update` (or `npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz`)
```

The `omzero` the server runs follows the server's updates, and `self-update` refuses to replace it. An `omzero` started by `npx` updates with `npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz`.

### iPhone app

It updates from the App Store.

## Releases

Each release publishes `update.json` next to its archives and `SHA256SUMS`:

```json
{"version": "0.2.5", "min_from": null, "manual": false, "notes_url": "https://github.com/couplet-physical-ai/omegastar-zero/releases/tag/v0.2.5"}
```

Maintainers set it with `scripts/release.sh vX.Y.Z [--manual] [--min-from A.B.C]`. See [CONTRIBUTING.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/CONTRIBUTING.md#releases).
