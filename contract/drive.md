# Drive

The `drive.*` operations: files and folders, shared drives, sharing, links, trash, versions, search, previews, quotas, comments and the hand-over of a deleted person's files. What the app's Drive section (`app/src/modules/drive`) sends and expects, and what MCP tools (`drive_*`) and `omzero drive …` commands are generated from.

The server answers from a bundled file engine (OpenCloud, run unmodified on K3s). Every engine call runs as the person who made the request, so the engine's own sharing rules apply on top of the OMZ permissions below. The engine's web UI, its user ids and its URLs never reach the app; desktop and phone sync apps talk to the engine's own host (see [Sync apps](#sync-apps)).

Status: v0.3.0. Additive: no existing operation changes, except that `people.delete` takes an optional `receiver` (see [Hand-over](#hand-over)).

## When Drive is not ready

| Answer | Meaning | The app shows |
|--------|---------|---------------|
| `GET /api/modules` has no `drive` entry, or `enabled: false` | The module is off. | Nothing; the section is hidden. |
| `404 drive_not_installed` | The module is on, the engine is not installed. | Admins: the setup page. Others: "Drive is not set up yet. Ask an admin." |
| `409 drive_not_ready` | The engine is installing or starting. | "Drive is starting" and a retry. |
| `409 drive_off` | An admin turned the engine off (`drive.admin_disable`). | "Drive is turned off" (admins: turn it on). |
| `409 drive_busy` | An install, removal, purge, turning on or off, re-applying the settings, a secret rotation, a backup or a restore is running. | Wait and retry. |
| `503 drive_unavailable` | The engine does not answer. | Retry. |

## Shapes

All times are RFC 3339 UTC text. Sizes are bytes (JSON numbers). Lists are pages, `{"items": [...], "next_cursor": "..." | null}`; pass `cursor` and `limit` (1 to 200, 50 by default).

Ids of drives, items, shares, links, members, versions and trash entries are the engine's, as opaque strings. They may hold `$`, `!`, `:` and `=`; send them percent-encoded in paths. An item id stays the same across rename and moves inside one drive, so comments, links and shares follow the file. People are OMZ person ids (`omz.people.id`), groups are People team or department ids. Engine user ids never appear.

Wherever a request takes a `drive_id`, the word `personal` means the caller's personal drive.

```text
DriveQuota    { total: number|null, used, remaining: number|null, state }      # total null = no limit; state normal|nearing|critical|exceeded
DriveSpace    { id, kind, name, description: string|null, root_id, quota: DriveQuota, role, owner_id: string|null,
                created_at: string|null, modified_at: string|null }
                # kind personal|shared; role viewer|editor|manager (the caller's role; manager on their own personal drive)
DriveItem     { id, drive_id, parent_id: string|null, name, path, kind, size, mime_type: string|null, etag: string|null,
                modified_at: string|null, modified_by: string|null, can_edit, can_share, can_delete, shared, has_preview,
                handover: DriveHandoverRef|null }
                # kind file|folder; path is the path inside the drive, "/" for the root, "/Plans/q1.txt";
                # modified_by is a display name; shared = it has shares or links; size of a folder = its content
DriveHandoverRef { id, from_name }                                             # set on a hand-over folder in the receiver's list
DriveCrumb    { id, name }
DriveFolderPage { items: DriveItem[], next_cursor, folder: DriveItem, crumbs: DriveCrumb[] }   # crumbs from the drive root to folder
DrivePrincipal { kind, id, name, email: string|null }                         # kind person|group
DriveShare    { id, item_id, target: DrivePrincipal, role, expires_at: string|null, created_at: string|null }  # role viewer|editor
DriveMember   { id, drive_id, target: DrivePrincipal, role, expires_at: string|null }                         # role viewer|editor|manager
DriveLink     { id, item_id, url, role, has_password, expires_at: string|null, name: string|null, created_at: string|null }
                # role view|edit|upload (upload: folders only, people may add files but not see them); url = <server>/drive/s/<token>
DriveSharedItem { item: DriveItem, shared_by: string|null, shared_at: string|null }
DriveTrashEntry { id, drive_id, name, kind, size, original_path, deleted_at: string|null }
DriveVersion  { id, item_id, size, modified_at: string|null, modified_by: string|null }
DriveSearchHit { item: DriveItem, snippet: string|null }                       # snippet: plain text around a content match
DriveTextFile { item_id, text, truncated, size, mime_type: string|null }
DriveDownloadLink { url, expires_at }                                          # url = <server>/api/v1/drive/dl/<token>
DriveUpload   { id, drive_id, parent_id, name, size, offset, done, item: DriveItem|null, expires_at, created_at }
DriveComment  { id, item_id, author_id: string|null, author_name, body, created_at, edited_at: string|null }
                # body is plain text with mentions in the mention markup (mentions.md)
DriveHandover { id, status: "pending"|"open"|"removed", leaver_id, leaver_name, leaver_email: string|null,
                receiver_id: string|null, receiver_name: string|null, drive_id: string|null, folder_id: string|null,
                folder_name: string|null, reason: string|null, created_by: string|null, created_at, removed_at: string|null }
                # pending: no receiver yet (receiver_*, folder_* null; reason says why); drive_id null until Drive saw it
DriveAppToken { id, label: string|null, created_at: string|null, expires_at: string|null, token: string|null }
                # token only in the answer that made it; never again
DriveSyncInfo { url: string|null, ready, needs_domain, username: string|null }
DriveStatus   { phase, enabled, ready, busy, message: string|null, image, sync_url: string|null,
                storage: DriveStorage, people: number, default_quota: number|null }
                # phase absent|installing|installed|failed
DriveStorage  { storage_class: string|null, size_gib, used: number|null, free: number|null }
              (used: bytes Drive's files take; free: bytes free on the volume, the disk's when the storage class does not enforce sizes)
DriveSettings { default_quota: number|null, storage_class: string|null, size_gib }
DrivePublicItem { name, kind, size, mime_type: string|null, modified_at: string|null, path }
DrivePublicLink { name, kind, role, expires_at: string|null, items: DrivePublicItem[] }                       # items: a folder's content
```

| Field | Rule |
|-------|------|
| `DriveItem.name`, folder and drive names | 1 to 255 characters; no `/`, `\`, no control characters, not `.` or `..`, no leading or trailing space. Invalid: `400 drive_invalid_name` with `fields.name`. |
| `DriveQuota.state` | From the engine: `nearing` past 75 %, `critical` past 90 %, `exceeded` at 100 %. |
| `DriveItem.can_*` | What the caller may do with the item in the engine (its permissions on it). The app hides actions that are not allowed. |
| `DriveItem.handover` | Only on hand-over folders listed in their receiver's personal drive root (see [Hand-over](#hand-over)). |
| `DriveLink.url` | Opens OMZ's public link page, never the engine's web UI. |
| `DriveUpload.expires_at` | An unfinished upload is dropped one day after its last chunk. |

## Permissions

| Permission | Allows | Who has it by default |
|------------|--------|-----------------------|
| `drive:read` | Browse, download, previews, search, versions, shares and comments to read, open uploads | member |
| `drive:write` | Create, upload, rename, move, copy, delete, restore, share with people and groups, shared drives, comments, app tokens | member |
| `drive:share_public` | Public links (`links_create`, `links_update`) | member |
| `drive:admin` | `admin_*`, quotas of others, every hand-over | admin |

Guests have none. The engine checks the item on top: a viewer of a shared folder can read it with `drive:write` but gets `403 drive_denied` on a change.

## Operations

All under `/api/v1/drive`, signed in unless marked public. Errors use the [error envelope](errors.md). `{drive}` and `{id}` are engine ids, percent-encoded.

### Drives

| Op | Method and path | Body or query | Answer |
|----|-----------------|---------------|--------|
| `drive.drives_list` | `GET /drives` | | page of DriveSpace: the personal drive first, then shared drives by name |
| `drive.drives_get` | `GET /drives/{drive}` | | DriveSpace |
| `drive.drives_create` | `POST /drives` | `{name, description?, quota?}` | `201` DriveSpace, the caller is its manager. `quota` needs `drive:admin`. |
| `drive.drives_update` | `PATCH /drives/{drive}` | any of `name, description, quota` | DriveSpace. Name and description: managers. `quota` (`null` = no limit): `drive:admin`. Personal drives: `409 drive_personal_drive`. |
| `drive.drives_delete` | `DELETE /drives/{drive}` | | `204`. Shared drives only, by a manager or `drive:admin`; the drive and its files are gone for good. |
| `drive.members_list` | `GET /drives/{drive}/members` | | page of DriveMember |
| `drive.members_add` | `POST /drives/{drive}/members` | `{person_id? , group_id?, role, expires_at?}` (exactly one target) | `201` DriveMember. The person, or each person in the team or department, is told (notification `drive.share`). |
| `drive.members_update` | `PATCH /drives/{drive}/members/{member}` | `{role?, expires_at?}` | DriveMember |
| `drive.members_remove` | `DELETE /drives/{drive}/members/{member}` | | `204`. The last manager cannot leave: `409 drive_last_manager`. |

### Files and folders

| Op | Method and path | Body or query | Answer |
|----|-----------------|---------------|--------|
| `drive.items_list` | `GET /items` | `drive_id?` (default `personal`), `parent_id?` (default the root), `limit`, `cursor` | DriveFolderPage: folders first, then files, by name (case-insensitive). In the receiver's personal root the hand-over folders come first. |
| `drive.items_get` | `GET /items/{id}` | | DriveItem |
| `drive.folders_create` | `POST /folders` | `{drive_id?, parent_id?, name}` | `201` DriveItem; `409 already_exists` when the name is taken |
| `drive.items_update` | `PATCH /items/{id}` | `{name?, parent_id?}` | DriveItem after the rename or move. A move to another drive: `409 drive_cross_drive_move` (copy, then delete). |
| `drive.items_copy` | `POST /items/{id}/copy` | `{parent_id, drive_id?, name?}` | `201` DriveItem, the copy. Works across drives. |
| `drive.items_delete` | `DELETE /items/{id}` | | `204`; the item goes to its drive's trash. A hand-over folder: see [Hand-over](#hand-over). |
| `drive.files_upload` | `POST /files` | multipart: `file` (at most 32 MiB), `drive_id?`, `parent_id?`, `name?`, `replace?` | `201` DriveItem. Same name: `409 already_exists`, unless `replace=true`, which stores a new version. Bigger files: `413 drive_too_large`, use uploads. |
| `drive.files_replace` | `PUT /items/{id}/content` | multipart: `file` (at most 32 MiB), `if_match?`; `If-Match` header | DriveItem; the old content becomes a version. The save path for in-app editors. With `If-Match` (or the `if_match` field) set to the `etag` read before, it saves only while the file is still that version: otherwise `412 drive_changed` and nothing is written. |
| `drive.files_content` | `GET /items/{id}/content` | `Range`, `If-None-Match`, `If-Range` headers | the bytes: `200` or `206`, `Accept-Ranges`, `ETag`, `Content-Disposition` (attachment, RFC 6266 file name). Folders: a zip. |
| `drive.files_text` | `GET /items/{id}/text` | `max_bytes?` (default 1 MiB, at most 4 MiB) | DriveTextFile. Not text: `415 drive_not_text`. |
| `drive.files_link` | `POST /items/{id}/link` | `{version_id?}` | `201` DriveDownloadLink, good for 5 minutes, for the caller only to hand out. A folder link downloads a zip. |
| `drive.files_download` | `GET /dl/{token}` | public; `Range`, `If-None-Match` | the bytes, as `files_content`. Expired, used up or unknown: `410 drive_link_expired`. |
| `drive.previews_get` | `GET /items/{id}/preview` | `size?` (32 to 1024, default 256) | an image (`image/png` or `image/jpeg`) the engine made; none: `404 not_found` |

### Uploads (large and resumable)

An upload session sends a file in chunks. The app speaks [tus](https://tus.io) 1.0.0 to it; agents and the CLI send numbered chunks as multipart.

| Op | Method and path | Body or query | Answer |
|----|-----------------|---------------|--------|
| `drive.uploads_create` | `POST /uploads` | `{drive_id?, parent_id?, name, size, replace?}` | `201` DriveUpload. Same name without `replace`: `409 already_exists`. Too big for the quota: `507 drive_quota`. |
| `drive.uploads_list` | `GET /uploads` | | page of the caller's unfinished DriveUploads |
| `drive.uploads_get` | `GET /uploads/{upload}` | | DriveUpload. `HEAD` answers the tus headers `Upload-Offset`, `Upload-Length`, `Tus-Resumable`. |
| `drive.uploads_put` | `PATCH /uploads/{upload}` | multipart: `offset`, `chunk` (at most 8 MiB); or tus: `Content-Type: application/offset+octet-stream`, `Upload-Offset`, `Tus-Resumable: 1.0.0` | multipart: DriveUpload (with `item` once `done`). tus: `204` with `Upload-Offset`, plus `X-Drive-Item-Id` once done. An offset that is not the current one: `409 drive_upload_offset`. |
| `drive.uploads_cancel` | `DELETE /uploads/{upload}` | | `204` |

Agents: up to about 3 MiB send `drive_files_upload`; above that `drive_uploads_create`, then `drive_uploads_put` with 2 MiB chunks (each MCP call is at most 4 MiB of JSON), until `done`. Read text with `drive_files_text`; fetch bytes through `drive_files_link`.

### Shared with me, sharing and links

| Op | Method and path | Body or query | Answer |
|----|-----------------|---------------|--------|
| `drive.shared_list` | `GET /shared` | | page of DriveSharedItem: what others shared with the caller, newest first |
| `drive.shares_list` | `GET /items/{id}/shares` | | page of DriveShare |
| `drive.shares_create` | `POST /items/{id}/shares` | `{person_id?, group_id?, role, expires_at?}` (exactly one target) | `201` DriveShare. The person, or each person in the team or department, is told (notification `drive.share`). |
| `drive.shares_update` | `PATCH /items/{id}/shares/{share}` | `{role?, expires_at?}` | DriveShare |
| `drive.shares_delete` | `DELETE /items/{id}/shares/{share}` | | `204` |
| `drive.links_list` | `GET /items/{id}/links` | | page of DriveLink |
| `drive.links_create` | `POST /items/{id}/links` | `{role, password?, expires_at?, name?}` | `201` DriveLink. Needs `drive:share_public`. |
| `drive.links_update` | `PATCH /items/{id}/links/{link}` | any of `role, password, expires_at, name` (`null` clears `password` and `expires_at`) | DriveLink. Needs `drive:share_public`. |
| `drive.links_delete` | `DELETE /items/{id}/links/{link}` | | `204` |
| `drive.public_get` | `GET /public/{token}` | public; `path?`, header `X-Drive-Password` | DrivePublicLink. A password is needed or wrong: `401 drive_password_required`. Expired or unknown: `410 drive_link_expired`. |
| `drive.public_content` | `GET /public/{token}/content` | public; `path?`, `X-Drive-Password` or `password` query, `Range` | the bytes, as `files_content` |
| `drive.public_upload` | `POST /public/{token}/files` | public; multipart `file` (at most 32 MiB), `X-Drive-Password` | `201` `{name}`; only on `edit` and `upload` links of folders |

### Trash and versions

| Op | Method and path | Body or query | Answer |
|----|-----------------|---------------|--------|
| `drive.trash_list` | `GET /drives/{drive}/trash` | | page of DriveTrashEntry, newest first |
| `drive.trash_restore` | `POST /drives/{drive}/trash/{entry}/restore` | `{parent_id?, name?}` (default: where it was) | DriveItem; the place is taken: `409 already_exists` (send a `name`) |
| `drive.trash_delete` | `DELETE /drives/{drive}/trash/{entry}` | | `204`, gone for good |
| `drive.trash_empty` | `DELETE /drives/{drive}/trash` | | `204` |
| `drive.versions_list` | `GET /items/{id}/versions` | | page of DriveVersion, newest first; the current content is not one |
| `drive.versions_restore` | `POST /items/{id}/versions/{version}/restore` | | DriveItem; the content before the restore becomes a version |
| `drive.versions_content` | `GET /items/{id}/versions/{version}/content` | `Range` | the bytes of that version |

Anyone who can read a file lists and downloads its versions (owners, drive members, and shares as viewer or editor);
restoring one needs edit access (`403 drive_denied` otherwise). The engine grants versions through its share roles
"including the history", which OMZ shares and adds drive viewers with. A share made before keeps its old role,
and its versions answer `403 drive_denied` until its role is changed once.

### Search, quota, comments

| Op | Method and path | Body or query | Answer |
|----|-----------------|---------------|--------|
| `drive.search` | `GET /search` | `q`, `drive_id?`, `content?` (default `true`: names and text inside files), `limit` | page of DriveSearchHit the caller can read |
| `drive.quota_get` | `GET /quota` | | DriveQuota of the caller's personal drive |
| `drive.comments_list` | `GET /items/{id}/comments` | | page of DriveComment, oldest first |
| `drive.comments_create` | `POST /items/{id}/comments` | `{body}` (1 to 10 000 characters) | `201` DriveComment. People it mentions who can read the item are told (`drive.mention`). |
| `drive.comments_update` | `PATCH /items/{id}/comments/{comment}` | `{body}` | DriveComment; only the author. Only newly mentioned people are told. |
| `drive.comments_delete` | `DELETE /items/{id}/comments/{comment}` | | `204`; the author or `drive:admin` |

Comments are OMZ's own, keyed by the item id, so they survive renames and moves inside a drive. Anyone who can read the item can read and add comments. Deleting the item for good deletes its comments.

### Sync apps

| Op | Method and path | Body or query | Answer |
|----|-----------------|---------------|--------|
| `drive.sync_get` | `GET /sync` | | DriveSyncInfo: the address to enter in the desktop and phone apps |
| `drive.app_tokens_list` | `GET /app-tokens` | | page of DriveAppToken (no `token`) |
| `drive.app_tokens_create` | `POST /app-tokens` | `{label?, expires_in_days?}` (1 to 365, default 30) | `201` DriveAppToken with `token`, for command-line sync (`opencloudcmd`): user name `DriveSyncInfo.username`, password the token |
| `drive.app_tokens_delete` | `DELETE /app-tokens/{token}` | | `204`; `token` is the DriveAppToken's `id` |

### Live editing

Word files (.docx), spreadsheets (.xlsx, .csv), presentations (.pptx) and PDFs open in the app's editors on the same
live-room engine as Docs pages. Each file has one Yjs room, its document stored by OMZ and written back into the file
as new versions by the server. Files over 50 MiB do not open live (`413 drive_too_large_to_edit`); other kinds answer
`415 drive_not_live`.

| Operation | Route | Answer |
|-----------|-------|--------|
| (socket) | `GET /items/{id}/live` | Upgrades to the file's room: the y-websocket protocol and acknowledgements of Docs' page rooms. |
| `drive.live_base` | `GET /items/{id}/live/base` | `200` the file content the room is built on (its seed), with `X-Live-Epoch`, `X-Live-Kind`, `X-Live-Etag`. |
| `drive.live_save` | `POST /items/{id}/live/save` | `200` `{ saved, item, copy }`: a new version now. No body. |

**Access.** Your Drive permission on the file, read through the file engine as you. Can view joins read-only
(your document updates are dropped, your presence shows), and Can edit may write. No access is refused
before the upgrade (`404`, as Docs). A session cookie opens a socket only from the server's own origin;
`Authorization: Bearer` (session or API key) works from anywhere. Every socket is checked again every 30 seconds
and after a share changes.

**Socket.** With `?ack=1` the first frame is message `101` followed by the 16 bytes of a uuid: the room's epoch,
the document it holds. A client that holds another epoch merges nothing. Then Docs' count (`102`), near-full (`103`)
and durable (`100`) acknowledgements follow. Presence states carry `user: { id, name, color }` with `id` the person's
id.

| Close | Meaning |
|-------|---------|
| 4401 | The session ended: sign in again. |
| 4403 | You no longer have access to the file. |
| 4404 | The file was deleted. |
| 4409 | Your access level changed: read it again, then reconnect. |
| 4413 | The room reached its size bound (64 MiB): the update that grew it was refused. |
| 1012 | The room started over from the file (it changed outside the room): reconnect; the epoch is new. |
| `429 drive_too_many_sockets` | More than 16 sockets of one person, or 100 in all, on one file. |

**The `omz` map.** The room's `Y.Map` named `omz`, written by the server. It holds `epoch`, `kind` and `snapshot`
(always `server`: the server writes every kind into the file). It also holds `etag` (the file version the next save
replaces), `dirty` (the room holds changes the file lacks), `savedAt`, `savedBy`, `seeded`, `leader` and `kept`.
Editors write only `seeded`.
`seed` ({client id: clock}) names what the server's seeding write of a spreadsheet room added. `seedSha256` is the hex SHA-256 of the `drive.live_base` bytes it was parsed from.
An editor that parsed exactly those bytes, and whose doc holds exactly that write, undeleted, skips applying the room over its parse.

- `seeded` is true from the start in Word and spreadsheet rooms (the server fills them). Slide and PDF rooms
  are filled by one editor. `leader` is the presence client id of the editor elected to fill the room. It is set only
  on rooms the server does not fill, and null once `seeded` is true. That editor fills the room from `drive.live_base`
  and sets `seeded`. If it leaves first, the next editor is elected; a fill left halfway starts the room over (1012).
- `kept` (`{ id, name }` or null): the copy file this room's previous document went to when the file changed outside
  the room (see Keep both). The next save clears it.

**Seeding.** A room is built once from the file when OMZ holds none for it, and again when the file changed outside
the room. Word rooms are sequenced by the server (Folio's room authority) over their seed, so every editor opens
the bytes of `drive.live_base`. Spreadsheet rooms are filled by the server with the shared workbook (a CSV keeps
every field as written and its own delimiter, line ends and byte-order mark).

**Saving.** Docs' "Saved" means OMZ stored the change. The server writes the room into the file as a new version
(with If-Match on `etag`) after 30 seconds without changes. It also writes at least every 3 minutes while people keep
editing, when the last person leaves, and on `drive.live_save`. Saves of one file run one at a time, off the request
path. A save is written as the editor in the room whose change it saves (the latest one when several), whoever asked
for it. So the file engine records that person as the version's author; `savedBy` names them.

**Keep both.** When the file changed outside the room (a new version from sync, an agent or the CLI), nothing
is overwritten. The room ends (sockets close with 1012). Its unsaved content as stored at that moment is kept as a new
file next to it. The copy is made by and named for the editor whose edits the file lacks ("Report (Ada's copy).docx").
It goes in their own drive when they may not add files to that folder. The file stays as it is, and the room starts
over from it with `kept` naming the copy.

That editor is the one in the room who made the unsaved changes (the latest first). It is never the person who changed
the file (an upload, a restored version) while someone else's changes are there. The editors whose edits it holds
are also told (`drive.kept`). `drive.live_save` then answers `saved: false` with `copy`.

A room that holds nothing unsaved and was not used for 30 days is forgotten (its file has every change); a deleted
file's room closes with 4404 and is forgotten.

### Hand-over

When an admin deletes a person (`people.delete`), they may name a receiver for the person's files: `DELETE /api/v1/people/{id}?receiver=<person id or email>`. Without `receiver` the admin doing the delete receives them. With Drive installed and the person known to Drive, before the account goes away the server, acting as the leaver:

1. makes a folder named after them (their display name; `Ada Example (2)` if taken) at the root of their own personal drive;
2. moves everything else there (ids, shares and links stay as they were);
3. shares that folder with the receiver as editor;
4. records a DriveHandover.

Then the delete goes on as before: People deletes the leaver's sign-in account, so they can no longer sign in anywhere, and the hand-over has already run. The engine account is never deleted. The folder shows in the receiver's personal drive root with `handover` set, and its files count against nobody's quota. The receiver can open, copy items into their own drive (`drive.items_copy`), and delete items. When the receiver (or `drive:admin`) deletes the hand-over folder, or deletes the last item in it, the server deletes the leaver's personal drive for good and marks the hand-over removed.

**A delete without `receiver` answers exactly as in v0.2.5** (`204`, no body, no new error), whatever Drive's state, and the files are never lost. Drive running: the admin doing the delete receives them, as above. Drive off, starting or failing, the default hand-over failing, or no person making the delete: the delete goes ahead, and the leaver's engine account and space stay. The server then records a pending DriveHandover (`status: "pending"`, `reason` says why) for someone Drive has seen.

An admin lists pending ones (`drive.handovers_list` with `status=pending` or `all=true`). The admin hands one to a person later (`drive.handovers_assign`), which makes the named folder and shares it as above. Or the admin discards it (`drive.handovers_delete`), which removes the leaver's space.

**Only a delete with `receiver` may answer the new errors**, and then nothing is deleted. An invalid receiver (the leaver, an inactive or unknown person) is `400 drive_receiver_invalid` with `fields.receiver`. With Drive installed but off or still starting, for a person who has used Drive, the answer is `409 drive_off` or `409 drive_not_ready`. When the engine fails during the hand-over, it is `502 drive_handover_failed`. Without Drive installed, `receiver` is checked and otherwise ignored.

The server reaches the leaver's files the way it reaches everyone's (below). It writes one audit entry `drive.handover` per run with the admin, the leaver (`target`), `receiver`, `started_at`, `ended_at` and `outcome`. The outcome is `done`, `nothing to hand over`, `failed`, or `kept for later` with its `reason`.

### How the server acts as a person

The engine records the real person as the owner and author of every change, and its own sharing rules apply on top of the OMZ permissions. The server reaches it as a person with a short-lived app token. The engine's own admin command makes the token in the engine's pod (`opencloud auth-app create --user-name <person id> --expiration 2h`). The token is sent as Basic auth and kept in memory only. The engine lists these tokens as `Generated via CLI`, and `drive.app_tokens_list` leaves them out.

On a person's first Drive call the server, as Drive's service account (`omz-drive`, client credentials), makes their engine account over the engine's Graph API. The user name is the person id, which is also the subject their sync apps sign in with. The server gives the account the engine role of their Drive permission. `drive:admin` maps to Admin, `drive:write` to User and `drive:read` to User Light. Keycloak gives Drive no way to act as anyone: no token exchange, no impersonation, no feature flag.

| Op | Method and path | Body or query | Answer |
|----|-----------------|---------------|--------|
| `drive.handovers_list` | `GET /handovers` | `all?` (`drive:admin`: everyone's, pending ones included), `status?` (`pending` needs `drive:admin`, or `open`) | page of DriveHandover: the open ones the caller received, newest first |
| `drive.handovers_assign` | `POST /handovers/{handover}/assign` | `{receiver}` (person id or email) | `drive:admin`, a pending hand-over: the files go to `receiver` as on delete; DriveHandover, `open` (or `removed` when there were no files). `400 drive_receiver_invalid`, `409 drive_handover_open` (it has a receiver), `409 drive_off`/`drive_not_ready`, `502 drive_handover_failed` |
| `drive.handovers_delete` | `DELETE /handovers/{handover}` | | `204`: the folder and the leaver's drive are deleted for good; a pending one (`drive:admin`): the leaver's drive |

### Live updates

`drive.events`, `GET /events`: a server-sent event stream for the caller. Event `change` with data `{"kind": "items"|"shares"|"drives"|"comments"|"trash", "drive_id": string|null, "item_id": string|null}` whenever a change made through OMZ touches something the caller can see; the app reloads what is open. A comment line every 25 seconds keeps the stream open.

### Admin (`drive:admin`)

| Op | Method and path | Body | Answer |
|----|-----------------|------|--------|
| `drive.admin_status` | `GET /admin/status` | | DriveStatus |
| `drive.admin_install` | `POST /admin/install` | `{storage_class?, size_gib?}` | `202` DriveStatus with `busy`; the install runs on. Installed: `409 already_exists`. |
| `drive.admin_enable` | `POST /admin/enable` | | DriveStatus |
| `drive.admin_disable` | `POST /admin/disable` | | DriveStatus; data and settings stay |
| `drive.admin_reconfigure` | `POST /admin/reconfigure` | | DriveStatus, after applying the current domain, sign-in clients and settings |
| `drive.admin_remove` | `POST /admin/remove` | | DriveStatus; the engine goes, its volumes and OMZ's Drive records stay, so an install finds the files again |
| `drive.admin_purge` | `POST /admin/purge` | `{confirm: "drive"}` | DriveStatus `absent`; removes the engine, its volumes, its secrets, its sign-in clients and every `omz.drive_*` row. Wrong word: `400 drive_confirm`. |
| `drive.admin_settings_get` | `GET /admin/settings` | | DriveSettings |
| `drive.admin_settings_set` | `PATCH /admin/settings` | any of `default_quota, storage_class, size_gib` | DriveSettings. `default_quota` applies to personal drives Drive sees for the first time after the change; the engine does not restart. `storage_class` and `size_gib` apply at the next install. |
| `drive.admin_quota_get` | `GET /admin/quota/{person}` | | DriveQuota of that person's personal drive |
| `drive.admin_quota_set` | `PUT /admin/quota/{person}` | `{total}` (`null` = no limit) | DriveQuota |
| `drive.admin_secret_rotate` | `POST /admin/secrets/rotate` | | DriveStatus; a new sign-in client secret, the engine restarts |
| `drive.admin_sync` | `POST /admin/sync` | | DriveStatus, after re-applying sign-in clients, roles and the people OMZ knows |

Backups go through the services operations: `services.backup --id drive`, `services.backups_list`, `services.backup_delete`, `services.restore`, `services.logs --id drive`.

## Error codes

| Status | Code | When |
|--------|------|------|
| 400 | `drive_invalid_name` | A name breaks the rule above (`fields.name`). |
| 400 | `drive_receiver_invalid` | `people.delete` got a receiver that cannot receive (`fields.receiver`). |
| 400 | `drive_confirm` | `admin_purge` without `confirm: "drive"`. |
| 401 | `drive_password_required` | A public link needs a password, or it was wrong. |
| 403 | `drive_denied` | The engine refuses the change for this person (for example a viewer of a shared folder). |
| 404 | `drive_not_installed` | The engine is not installed. |
| 404 | `not_found` | No such drive, item, share, link, version, trash entry, upload, comment or hand-over, or the caller cannot see it. |
| 409 | `already_exists` | The name is taken in that folder. |
| 409 | `drive_not_ready` | The engine is installing or starting. |
| 409 | `drive_off` | The engine is turned off. |
| 409 | `drive_busy` | An install, removal, purge, turning on or off, re-applying the settings, a secret rotation, a backup or a restore is running. |
| 409 | `drive_cross_drive_move` | A move between drives; copy, then delete. |
| 409 | `drive_live_closed` | `live_save` on a file that is not open in an editor. |
| 409 | `drive_handover_open` | `handovers_assign` on a hand-over that already has a receiver. |
| 409 | `drive_personal_drive` | The operation is for shared drives only. |
| 409 | `drive_last_manager` | A shared drive needs at least one manager. |
| 409 | `drive_upload_offset` | The chunk does not start at the upload's offset (`Upload-Offset` header has the right one). |
| 410 | `drive_link_expired` | A download or public link expired or was revoked. |
| 412 | `drive_changed` | `files_replace` with an `If-Match` that is no longer the file's `etag`: someone saved in between. |
| 413 | `drive_too_large` | A file over 32 MiB to `files_upload`, `files_replace` or `public_upload`, or a chunk over 8 MiB. |
| 413 | `drive_too_large_to_edit` | A file too big for a live room; it opens read-only. |
| 415 | `drive_not_live` | A live room for a kind of file with no editor. |
| 415 | `drive_not_text` | `files_text` on a file that is not text. |
| 429 | `drive_too_many_sockets` | Too many live sockets on one file. |
| 500 | `drive_live_broken` | A file's live room does not open. |
| 502 | `drive_engine` | The engine failed. The server log has the cause. |
| 502 | `drive_handover_failed` | The hand-over to a named receiver failed; the person was not deleted. |
| 503 | `drive_live_busy` | A file's room is still closing. |
| 503 | `drive_unavailable` | The engine does not answer. |
| 507 | `drive_quota` | Not enough space left in the drive. |
| 507 | `drive_backup_space` | Not enough free disk for a backup. |

## Mentions

Kind `file` in the [mention markup](mentions.md): `@[q1.txt](file:<mention id>)`. The mention id is the item id with `$` written `--s` and `!` written `--n` (mention ids hold only letters, digits and `-`). The app opens it at `/drive/items/<item id>`. Not notified. `mentions.search` finds files the writer can read by name.

## Notifications

Sent through notify as module notices, each opening `/drive/items/<item id>` (or `/drive/drives/<drive id>`):

| Kind | When | Who |
|------|------|-----|
| `drive.share` | Someone shared a file or folder with you, or added you to a shared drive. | The person; for a group, its members. |
| `drive.mention` | A comment mentions you. | The person, if they can read the file. |
| `drive.handover` | You received a deleted person's files. | The receiver. |
| `drive.quota` | A personal drive passed 90 %. | Its owner, once per crossing. |
| `drive.kept` | A file you were editing live changed elsewhere; your unsaved edits were kept as a copy (it opens the copy). | The editors whose edits it holds and who can open the copy, not the person who changed the file. |

## App routes

| Path | Page |
|------|------|
| `/drive` | The caller's personal drive root. |
| `/drive/drives/<drive id>` and `/drive/drives/<drive id>/<folder id>` | A drive, a folder in it. |
| `/drive/items/<item id>` | One item: a folder opens, a file opens its preview with comments. |
| `/drive/shared`, `/drive/trash`, `/drive/search?q=` | Shared with me, the personal trash, search. |
| `/drive/trash/<drive id>` | A shared drive's trash. |
| `/drive/sync` | Sync apps: the Drive host, app tokens. |
| `/drive/admin` | Drive admin: install, storage, turn off, backup, remove. |
| `/drive/s/<token>` | The public link page; no sign-in. |

The app opens a file with an in-app editor when one is registered for its type (`app/src/modules/drive/editors.ts`): Word (`.docx`), sheets (`.xlsx`, `.csv`), slides (`.pptx`) and PDF. Other files preview and download. An editor saves with `drive.files_replace` and `If-Match` set to the `etag` it opened; on `412 drive_changed` it keeps both copies and never overwrites.
