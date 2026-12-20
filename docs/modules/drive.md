# Drive

Drive keeps people's files on the server. It has a personal drive for each person, shared drives for teams, sharing with people and groups, public links, trash, versions, comments and search inside files. People use the app's Drive section, desktop and phone apps sync through the Drive host, and agents use MCP and `omzero drive`.

The files live in a bundled file engine, [OpenCloud](https://github.com/opencloud-eu/opencloud) 9.1.2 (Apache-2.0), run unmodified from its official image on K3s. [Apache Tika](https://tika.apache.org) 4.2.0 (Apache-2.0) runs beside it to read the text inside files for search. People never see OpenCloud's own web pages. The app, the API, the MCP tools and the CLI all go through the server, which checks permissions and calls the engine as the person who asked.

## How it works

The server runs the engine as one service, `omz-drive`. On K3s that is a Deployment with one replica and a `Recreate` strategy, a ClusterIP Service on port 9200, a Secret with its settings and two volume claims. The pod holds two containers: `drive` (OpenCloud, memory limit 2 GiB) and `tika` (Tika on port 9998, memory limit 1 GiB). `tika` starts first, and the Service does not expose it. [K3s](../k3s.md#drive) lists every object.

OpenCloud keeps no SQL database. Its files and its own records are on the volume `omz-drive-data` (`/var/lib/opencloud`), its generated configuration on `omz-drive-config` (`/etc/opencloud`). The server keeps what it adds in its own database, in the `omz.drive_*` tables: the people the engine knows, download links, open uploads, comments, hand-overs and the notices already sent.

The server calls the engine as the person who asked, so the engine records the real person as the owner and author of every change. The engine's own sharing rules apply on top of the OMZ permissions. The server uses a short-lived app token that the engine's own admin command makes in the engine's pod (`opencloud auth-app create`, two hours). The token is kept in the server's memory only.

On a person's first Drive call the server makes their engine account over the engine's API, as Drive's own service account (the confidential Keycloak client `omz-drive`). It keeps the account's role in line with their OMZ permissions: `drive:admin`, `drive:write` and `drive:read` map to the engine's admin, user and light user roles. Keycloak gives Drive no way to act as anyone, and runs with its default features.

Desktop and phone apps sign in to the engine through the server's Keycloak with the person's own account.

The images are pinned in `server/src/lib/runtime/images.ts`: `docker.io/opencloudeu/opencloud:9.1.2` and `docker.io/apache/tika:4.2.0`. A release that moves a pin rolls the engine out on update. OpenCloud migrates its own data when it starts.

## Turn it on and off

The module is on by default, but nothing runs until an admin installs it. Until then Drive operations answer `404 drive_not_installed`, admins see the install page in Drive, and everyone else sees "Drive is not set up yet".

In the app, open Drive, then Admin, set the space for files and press Install Drive. From a terminal:

```sh
omzero drive admin install --data '{"size_gib": 200}'
omzero drive admin status        # phase, enabled, ready, image, sync_url, storage, people
```

Installing runs in the background. It makes the engine's secrets, its Keycloak clients and the Drive host, starts the pod, waits until it answers and signs in once as the server. The first install pulls both images, so it takes as long as the download. `drive.admin_status` follows it: `phase` goes from `installing` to `installed` (or `failed`, with the reason in `message`; install again to retry).

The other admin operations, on the Admin page and as commands:

| Command | What it does |
|---------|--------------|
| `omzero drive admin disable` / `enable` | Stop the engine and start it again. Files, shares and links stay. While it is off, Drive answers `409 drive_off`. |
| `omzero drive admin reconfigure` | Apply the current domain, sign-in clients and settings again. |
| `omzero drive admin sync` | Apply the sign-in clients, roles and the people OMZ knows again. |
| `omzero drive admin secret-rotate` | A new sign-in client secret. The engine restarts, so Drive is away for a minute. |
| `omzero drive admin settings-get` / `settings-set` | The default quota, the storage class and the volume size (see [Storage and quotas](#storage-and-quotas)). |
| `omzero drive admin remove` | Remove the engine (see [Remove and purge](#remove-and-purge)). |
| `omzero drive admin purge --data '{"confirm": "drive"}'` | Remove the engine and everything Drive kept. |

The MCP tools have the same names with underscores, such as `drive_admin_install` and `drive_admin_status`. Every admin operation needs `drive:admin`.

Turning the module itself off, under Settings → Modules or with `omzero api PATCH /api/modules/drive --data '{"enabled": false}'`, hides Drive from the app, MCP and the CLI. Its files stay.

## What people do

The Drive section has My drive, Shared with me, Shared drives, Trash and Apps, a search field, and Admin for admins.

- My drive: each person's own files and folders. Create folders, upload, rename, move, copy and delete. Folders list first, then files, by name.
- Shared with me: what others shared with you, newest first.
- Shared drives: drives a team owns together. Whoever makes one is its manager. Managers add people and groups as viewers, editors or managers, and rename or delete the drive. A shared drive keeps at least one manager. Deleting a shared drive deletes its files for good.
- Trash: deleting a file or folder moves it to its drive's trash. Restore it where it was, or under a new name when the place is taken. Delete entries for good one by one, or empty the trash.
- Search: by name, and by the text inside files. Tika reads the text in the background, so a new file is found by its content a short while after the upload.
- Uploads: drag files onto a folder or pick them. Every upload goes in chunks (8 MiB from a browser, 4 MiB from the desktop and phone apps), so a file of any size within the quota works. An upload cut by a reload or a lost connection goes on where it stopped. An unfinished upload is dropped one day after its last chunk.
- Downloads: a file downloads with resume support. A folder downloads as a zip.
- Previews: images, PDFs, text, video and audio show in the app. Other files show the engine's picture of them when it has one, and a Download button.
- Versions: replacing a file keeps the old content as a version. List the versions, download one, or restore it; the content before a restore becomes a version too. Anyone who can read the file lists and downloads its versions; restoring one needs edit access.
- Sharing: share a file or folder with a person or a group as viewer or editor, with an optional end date. The person, or each member of the group, gets a notification, and the same goes for a person or group added to a shared drive.
- Links: a public link to a file or folder, with a role, an optional password, an optional expiry and a name. The role is view, edit, or upload for folders, where people add files without seeing the others. A link opens a page of the server at `/drive/s/<token>` without signing in. Delete a link to stop it at once. Making and changing links needs `drive:share_public`.
- Comments: anyone who can read a file can read and add comments. Type `@` to mention someone; people the comment mentions who can read the file get a notification. Each person edits their own comments; the author or a `drive:admin` deletes one. Comments stay with a file across renames and moves inside its drive, and go when the file is deleted for good.
- Mentions elsewhere: `mentions.search` finds files the writer can read by name, as `@[q1.txt](file:<mention id>)`, which opens the file in Drive. The mention id is the item id with `$` written `--s` and `!` written `--n`, since mention ids hold only letters, digits and `-`.
- A full drive: when a person's own drive passes 90 % of its quota, they get one notification. It comes again only after the drive was under 90 % in between.
- Live updates: open folders change on their own when someone changes something through the server.

Every item has an id that stays the same across renames and moves inside its drive, so links, shares and comments follow the file. The app opens one at `/drive/items/<item id>`.

## Office files

Word (`.docx`), Excel (`.xlsx` and `.csv`), PowerPoint (`.pptx`) and PDF files open in the app, in OMZ's own editors, and several people can edit the same file at once. A save keeps the old content as a version. It goes through `drive.files_replace` with `If-Match`, which answers `412 drive_changed` when someone saved in between, so a save never overwrites a newer one. When the file changes elsewhere (an upload, sync, a restored version) while an editor has unsaved edits, the edits are kept as a copy. The copy is named for that editor ("Report (Ada's copy).docx") and goes next to the file, or in their own drive when they may not add files there.

The editor sees a line naming the copy and gets a notification. Other files preview and download.

## Sync apps

The Apps page shows the address to enter in the OpenCloud desktop app and the OpenCloud phone apps, and the app tokens for command-line sync.

- The address is the Drive host: `https://drive.<domain>` with a domain. Without one it is the server's address on a dedicated port from 7446 to 7499, with the server's own certificate, which the phone apps refuse. Sync apps need the server to have a domain; `drive.sync_get` says so in `needs_domain`. The daemon serves the host itself and passes only the paths the sync apps use (WebDAV, uploads, the sharing and graph APIs, sign-in discovery) to the engine. Everything else, the engine's web pages included, answers 404.
- The desktop and phone apps sign in through the server's usual sign-in page with the person's own account. Keycloak has a public client for each of them: `OpenCloudDesktop`, `OpenCloudAndroid` and `OpenCloudIOS`.
- Command-line sync (`opencloudcmd`) cannot sign in through a browser. Make an app token on the Apps page or with `omzero drive app-tokens-create --data '{"label": "build server", "expires_in_days": 90}'`. The user name is the one the Apps page shows, and the token is the password. The token shows once. Tokens work for 1 to 365 days (30 by default), and deleting one stops the sync that uses it.

## Storage and quotas

The data volume is 100 GiB unless the install says otherwise (`size_gib`); the config volume is 1 GiB. Both use the storage class in Drive's settings (`storage_class`), else the server's `[runtime] storage_class`, else the cluster's default. With K3s's default, `local-path`, the volumes are directories under `/var/lib/rancher/k3s/storage` on the root disk, and the size is not enforced.

To keep files on a data disk, either:

- give Drive a storage class whose volumes are on that disk. You make the class on the cluster (OMZ makes no cluster-wide objects): `omzero drive admin install --data '{"storage_class": "data-disk", "size_gib": 500}'`; or
- start K3s with `--default-local-storage-path` on the data disk, which moves every `local-path` volume made afterwards.

`storage_class` and `size_gib` apply at the next install; set them before installing, with the install or with `omzero drive admin settings-set`. The Admin page shows how much Drive's files take and the free space. With a class that does not enforce sizes, the free space is the disk's.

Quotas:

- Default per person: Space per person on the Admin page, or `omzero drive admin settings-set --data '{"default_quota": 10737418240}'` (bytes; `null` for no limit). The server gives it to each personal drive the first time it sees one after the change. The engine does not restart.
- One person: `omzero drive admin quota-set <person id> --data '{"total": 21474836480}'`, and `admin quota-get` to read it.
- A shared drive: its `quota` on create or update, with `drive:admin`.
- Everyone sees their own with `omzero drive quota-get`, and the app shows it. A drive past its quota refuses uploads with `507 drive_quota`.

## Backups

Drive's files are on its volumes, so Drive makes its own backup. `services.backup` with id `drive` holds the engine still: the pod restarts with the volumes mounted and the engine stopped. It writes a tar of `/var/lib/opencloud` and `/etc/opencloud` to the backups folder and starts the engine again. Drive is away while it runs. It refuses with `507 drive_backup_space` when the server has less free disk there than Drive's files take. `services.restore` holds the engine still in the same way, replaces both directories with the archive and starts the engine again.

The backups folder is `<data_dir>/backups/drive/` on the server unless you pick another. Pick another when Drive's volume is on a data disk. Set it as Backups folder on the Admin page, or with `omzero drive admin settings-set --data '{"backup_dir": "/data/backups/drive"}'` (an absolute folder on the server; `null` for the default). `services.backups_list`, `restore` and `backup_delete` find the backups there. Backups made before a change stay in the old folder, so move them along if you want them listed.

```sh
omzero services backup --id drive
omzero services backups-list
omzero services restore --id drive --data '{"file": "<file from the backup>"}'
omzero services backup-delete --id drive --file <file>
omzero services logs --id drive --lines 200
```

The `services.*` operations need `services:admin`. OMZ's own Drive records (comments, links, uploads, hand-overs) are in the server's database and go with its backup.

For a large drive, back up the volume directories themselves instead: with `local-path` they are `/var/lib/rancher/k3s/storage/pvc-…_<namespace>_omz-drive-data` and `…_omz-drive-config`. Turn the engine off first (`omzero drive admin disable`) and on again after.

## Remove and purge

`drive.admin_remove` takes the engine away: its Deployment, Service and Secret, the Drive host, the issuer redirect and its Keycloak clients. The volumes, the engine's secrets and OMZ's Drive records stay, so a later install finds every file again.

`drive.admin_purge` removes everything Drive made. The app asks you to type `drive`; the API takes `{"confirm": "drive"}` and refuses anything else with `400 drive_confirm`. It removes:

- the engine's Deployment, Service and Secret, and the Drive host;
- both volume claims, `omz-drive-data` and `omz-drive-config`, and with `local-path` their directories and every file in them;
- the issuer redirect `omz-drive-issuer`;
- the Drive Keycloak clients (`omz-drive`, `OpenCloudDesktop`, `OpenCloudAndroid`, `OpenCloudIOS`);
- the engine's secrets, every `omz.drive_*` row, and Drive's engine state and settings.

Nothing else changes: other modules, people, their sign-in accounts and the Drive permissions in Access stay. The record that members were given Drive once (`drive.member_granted`) stays too, so a later install does not give members Drive again after an admin took it away. Backups in a backups folder you picked stay where they are. After a purge, `sudo k3s kubectl -n omz get all,pvc,secret -l omzero.io/service=omz-drive` finds nothing, and a new install starts empty.

## When a person is deleted

Deleting a person in People asks who receives their files. The admin doing the delete receives them unless they pick someone else. With the API, MCP or the CLI, pass `receiver`, a person id or email:

```sh
omzero people delete lin@example.com --receiver ada@example.com
```

Before the account goes, the server acts as the person once more, through the engine (no sign-in account is used). It makes a folder named after them (`Lin Example`, or `Lin Example (2)` when taken) in their own drive and moves everything there. It shares the folder with the receiver as editor. Then the delete goes on as usual.

- The folder shows at the top of the receiver's My drive, marked as the deleted person's files. It counts against nobody's quota.
- File ids stay the same, so what the person shared with others stays shared, and their links keep working.
- The receiver can open the files, copy them into their own drive and delete them. Deleting the folder, or the last item in it, deletes the person's drive for good. `omzero drive handovers-list` lists open hand-overs, and `handovers-delete` deletes one with its folder.
- The person's sign-in account is deleted as before, so they cannot sign in. The engine keeps its own account for them, which nobody can use; it is never deleted.
- A person who never used Drive, or whose drive is empty, has nothing to hand over.
- Each hand-over writes one audit entry, `drive.handover`. It names who deleted the person, the person, the receiver, and when it started and ended. It also says how it ended: `done`, `nothing to hand over`, `failed`, or `kept for later` with the reason.

A delete without `receiver` answers exactly as it did before Drive: `204`, whatever Drive's state. Drive may be unable to hand the files to you: it is off, starting or failing, or the delete was made with an API key that is no person. The delete then still goes ahead. The files then wait as a pending hand-over: the person's engine account and space stay. Admins see pending hand-overs on Drive's Admin page and with `omzero drive handovers-list --status pending`. They either hand one to someone, which makes the named folder in that person's drive as above, or discard it, which deletes the person's drive:

```sh
omzero drive handovers-list --status pending
omzero drive handovers-assign <handover> --data '{"receiver": "ada@example.com"}'
omzero drive handovers-delete <handover>
```

Only a delete with `receiver` can be refused for the files, and then nothing is deleted:

- a receiver who is the person themself, inactive or unknown: `400 drive_receiver_invalid` on `receiver`;
- Drive installed but turned off (`drive.admin_disable`) or still starting, for someone who has used Drive: `409 drive_off` or `409 drive_not_ready`;
- the engine failing during the hand-over: `502 drive_handover_failed`.

Without Drive installed, `receiver` is checked and otherwise ignored; if Drive was installed before and removed without a purge, the files of someone it saw wait as a pending hand-over.

The receiver gets a notification that opens the folder.

## Permissions

| Permission | Allows |
|------------|--------|
| `drive:read` | Browse, download, previews, search, versions, and reading shares and comments. |
| `drive:write` | Create, upload, rename, move, copy, delete and restore; share with people and groups; shared drives; comments; app tokens. |
| `drive:share_public` | Public links. |
| `drive:admin` | The `drive.admin_*` operations, other people's quotas and every hand-over. |

The built-in `member` role holds `drive:read`, `drive:write` and `drive:share_public`, and `admin` everything. Guests have none. The engine checks each item on top: a viewer of a shared folder can read it but gets `403 drive_denied` on a change.

## Limits and errors

| Limit | Value |
|-------|-------|
| One request (`files_upload`, `files_replace`, a public link upload) | 32 MiB; bigger files go through upload sessions |
| One upload chunk | 8 MiB |
| A name | 1 to 255 characters; no `/`, `\` or control characters, not `.` or `..`, no space at either end |
| A download link (`files_link`) | 5 minutes |
| `files_text` | 1 MiB by default, at most 4 MiB |
| A comment | 10 000 characters |
| Lists | 50 to a page by default, at most 200 |

| Status | Code | When |
|--------|------|------|
| 400 | `drive_invalid_name` | A name breaks the rule above (`fields.name`). |
| 400 | `drive_receiver_invalid` | `people.delete` got a receiver that cannot receive (`fields.receiver`). |
| 400 | `drive_confirm` | `admin_purge` without `confirm: "drive"`. |
| 401 | `drive_password_required` | A public link needs a password, or it was wrong. |
| 403 | `drive_denied` | The engine refuses the change for this person. |
| 404 | `drive_not_installed` | The engine is not installed. |
| 404 | `not_found` | No such drive, item, share, link, version, trash entry, upload, comment or hand-over, or the caller cannot see it. |
| 409 | `already_exists` | The name is taken in that folder. |
| 409 | `drive_not_ready` | The engine is installing or starting. |
| 409 | `drive_off` | The engine is turned off. |
| 409 | `drive_busy` | An install, removal, purge, backup or restore is running. |
| 409 | `drive_cross_drive_move` | A move between drives; copy, then delete. |
| 409 | `drive_personal_drive` | The operation is for shared drives only. |
| 409 | `drive_last_manager` | A shared drive needs at least one manager. |
| 409 | `drive_upload_offset` | The chunk does not start at the upload's offset. |
| 410 | `drive_link_expired` | A download or public link expired or was deleted. |
| 412 | `drive_changed` | `files_replace` with an `If-Match` that is no longer the file's `etag`. |
| 413 | `drive_too_large` | A file over 32 MiB in one request, or a chunk over 8 MiB. |
| 415 | `drive_not_text` | `files_text` on a file that is not text. |
| 502 | `drive_engine` | The engine failed. The server log has the cause. |
| 502 | `drive_handover_failed` | The hand-over failed; the person was not deleted. |
| 503 | `drive_unavailable` | The engine does not answer. |
| 507 | `drive_quota` | Not enough space left in the drive. |
| 507 | `drive_backup_space` | Not enough free disk for a backup. |

## For agents

Every Drive operation is an MCP tool and a command: `drive.items_list` is the tool `drive_items_list` and the command `omzero drive items list` (or `items-list`). The wire shapes are in [contract/drive.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/drive.md).

```sh
omzero drive drives list
omzero drive folders create --data '{"name": "Reports"}'
omzero drive files upload --file file=@notes.txt --parent_id <folder id>
omzero drive items list --parent_id <folder id>
omzero drive files text <item id>
omzero drive files content <item id> > notes.txt
omzero drive shares create <item id> --data '{"person_id": "0193a8c4-…", "role": "viewer"}'
omzero drive links create <item id> --data '{"role": "view", "expires_at": "2027-01-31T00:00:00Z"}'
omzero drive search --q census
omzero drive items delete <item id>
omzero drive trash empty personal
```

Large files go in chunks: `uploads create` with the name and size, then `uploads put` with each chunk at the current offset until the answer says `done`. Chunks are 8 MiB over the CLI and 2 MiB over MCP, whose calls are capped at 4 MiB of JSON. Over MCP, send files of up to about 3 MiB with `drive_files_upload`, read text with `drive_files_text`, and fetch bytes through the URL `drive_files_link` answers. [MCP](../agents/mcp.md#drive) and the [CLI](../agents/cli.md#drive) have the recipes.
