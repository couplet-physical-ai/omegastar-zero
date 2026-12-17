# Updates

From v0.2.4 on, a server updates itself from **Settings → Server → Updates**, and everything connected to it follows: open browser tabs reload to the new web app, the desktop app offers its own update, and `omzero` on people's computers says when it is older than the server. Admins no longer need SSH and `npx` for a plain code release. The installer is still the way to set up a server, to move to a new major version and to install a release marked for a manual upgrade (see [What the server will not install](#what-the-server-will-not-install)).

## How it works

Every 6 hours the server asks GitHub Releases for the latest release of `couplet-physical-ai/omegastar-zero`. When that release is newer, every admin gets a notification and a line at the top of the app, once per version: *Omegastar Zero 0.2.5 is available; this server runs 0.2.4.* **Not now** hides the line until the next version.

**Settings → Server → Updates** shows:

- **This server**: the version it runs.
- **Latest release**: its version, its state (*Up to date*, *Update available* or *Needs the installer*) and when it was published.
- **Why not here**: why the server cannot install it, when it cannot.
- **Release notes**: the start of the notes and a link to all of them.
- **Last checked**: when, when the next check runs, and where releases come from.
- **Check now** asks at once. **Update now** installs the latest release, after a confirmation.
- **Check for updates**: Off, or every 1 to 24 hours (6 by default).
- **Install updates automatically**: off by default. When on, a newer release that the server may install starts installing in the hour after the **Maintenance window** (03:00 by default, the server's local time), at most once a night per version.

### What Update now does

1. **Downloading**: the server checks for the latest release again, then downloads `SHA256SUMS` and the archive for its platform, `omzero-<target>.tar.gz` (for example `omzero-x86_64-unknown-linux-gnu.tar.gz`). The group shows the percentage.
2. **Verifying**: the archive's SHA-256 must be the one `SHA256SUMS` lists, or the update stops here.
3. **Unpacking**: the archive (the `omzero` executable, the web app and the install progress view) goes into a new directory next to the running release. Links and files outside the archive's own directory are refused. The new `omzero version` must answer with the release's version.
4. **Restarting**: the server hands over to its update unit, which points `current` at the new release and restarts the server's systemd unit. Open apps lose the connection for a few seconds.
5. **Waiting for the new version to start**: the new server must answer `/healthz` as the new version, twice in a row, within 2 minutes. The database migrations run as it starts, as they do after the installer. The bundled services on K3s are left alone; the new server reconciles them on start only when the release pins new images, as it always does.
6. **Done**, or **rolled back**: when the new server does not answer in time, the update unit points `current` back at the release before, restarts it and records why, for example *it did not answer as 0.2.5 within 120 s (last: connection refused); the service was activating/auto-restart, result exit-code, exit status 1, restarted 4 times; last log: …*.

The group follows every step through the restart, and the admin's page reloads itself when the new version answers. The audit log records each check (`server.update.check`), each start (`server.update.apply`), and how each update ended (`server.update.done`, `server.update.rolled_back` or `server.update.failed`) with the versions and the reason, plus every settings change (`server.update.settings`). Automatic checks and installs are recorded with the actor `system`. Admins are notified of how every update ended.

### What the server will not install

Update now installs only a release that is:

- **newer** than the running version: a server never moves back by itself;
- **of the same major version**: `0.x` to `0.y`, or `1.x` to `1.y`. A new major version needs the installer and its upgrade notes;
- **not marked for a manual upgrade**: the release's `update.json` says `"manual": false` (or the release has none), and no line of its notes is `manual_upgrade` on its own;
- **allowed from this version**: when `update.json` names `min_from`, the running version is that or newer.

Otherwise **Latest release** says *Needs the installer* and **Why not here** says why. Follow [Upgrade](../upgrade.md) for that release.

The server also cannot update itself when it does not run from the installer's layout: it must run as root under a systemd unit, from `/usr/local/lib/omegastar-zero/versions/<release>/omzero`. **Why not here** names what is missing.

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

A release directory is named by its version and the start of its executable's SHA-256. Switching releases is one rename of the `current` link, so the executable, the web app and the progress view always change together. After a successful update only `current` and `previous` are kept.

The daemon cannot restart itself and then watch the result, so a one-shot unit does that part: `omegastar-zero-update.service`, written by the installer next to `omegastar-zero.service`. It runs `omzero update-finish --job /var/lib/omegastar-zero/update/job.json`, nothing starts it at boot, and only the daemon starts it. The daemon already runs as root, so it needs no sudoers entry and no polkit rule to start that unit, and the unit lives outside the daemon's process, so the restart does not end it. The job file (mode `0600`) holds the two releases, the unit and the step the update is at.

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

`apply` prints each step, waits through the restart and exits non-zero when the update rolled back or failed. Agents have the same operations as MCP tools: `server_update_status`, `server_update_check`, `server_update_apply`, `server_update_settings` and `server_update_settings_set`. They need the `admin` permission (`platform:admin`).

### Air-gapped servers and mirrors

Set these in the server's environment with a systemd drop-in, `sudo systemctl edit omegastar-zero`:

```ini
[Service]
Environment=OMZ_RELEASE_BASE=https://mirror.example.com/omz/v0.2.5
```

- `OMZ_RELEASE_BASE`: a directory of one release's assets instead of GitHub, `https://…` or `file:///…`, the same variable the npm installer reads. It must hold `SHA256SUMS`, the `omzero-<target>.tar.gz` archives and `update.json` (or `latest.json`), which names the version. Copy the assets of a GitHub release into it as they are.
- `OMZ_RELEASE_API`: another latest-release API in GitHub's format, such as a GitHub Enterprise mirror.
- `OMZ_UPDATE_HEALTH_SECS`: how long a new release gets to start, 10 to 1800 seconds (120 by default).

### Rolling back by hand

The previous release stays on disk. To run it again:

```sh
sudo ln -sfn "$(readlink /usr/local/lib/omegastar-zero/previous)" /usr/local/lib/omegastar-zero/current.new
sudo mv -T /usr/local/lib/omegastar-zero/current.new /usr/local/lib/omegastar-zero/current
sudo systemctl restart omegastar-zero
```

An older release starts on a database a newer one migrated: it skips the migrations it does not know, the same way an automatic rollback does. A release whose database changes an older release cannot run on is marked for a manual upgrade, so it never installs from the app.

## The apps follow the server

- **Browser tabs**: every answer of the server carries its version (`x-omz-version`), and each open tab also asks `/healthz` every minute, when it comes back into view, and every two seconds while the server restarts. When the version changes, the tab shows *Omegastar Zero was updated, reloading…* and reloads to the new web app. Form drafts are kept in the tab's session storage, so they survive the reload. A tab whose web app is older than the server's version reloads at once, so it never talks to an API newer than it knows.
- **Desktop app**: it checks for a new app every 6 hours and at start. **Settings → About → Update now** and the command palette's **Update the app now** download, install and relaunch it in one go. When the server it is connected to runs a newer version than the app, the app says so at the top (*The server runs Omegastar Zero 0.2.5; this app is 0.2.4. Update the app to match.*) with **Update now**. A desktop app update appears once the release's macOS build is published.
- **The CLI**: `omzero self-update` replaces the `omzero` on your computer with the latest release's for your platform, after checking it against the release's `SHA256SUMS` and running it once. `omzero self-update --check` only says whether one is out. When a server answers with a newer version than the CLI, the CLI prints one line on standard error: *note: the server runs 0.2.5 and this omzero is 0.2.4; update it with `omzero self-update` (or `npx omegastar-zero@latest`)*. The `omzero` the server itself runs follows the server's updates; `self-update` refuses to replace it, and an `omzero` started by `npx` updates by running `npx omegastar-zero@latest`.
- **iPhone app**: it updates from the App Store.

## Releases

Each release publishes `update.json` next to its archives and `SHA256SUMS`:

```json
{"version": "0.2.5", "min_from": null, "manual": false, "notes_url": "https://github.com/couplet-physical-ai/omegastar-zero/releases/tag/v0.2.5"}
```

Maintainers set it with `scripts/release.sh vX.Y.Z [--manual] [--min-from A.B.C]`; see [CONTRIBUTING.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/CONTRIBUTING.md#releases).
