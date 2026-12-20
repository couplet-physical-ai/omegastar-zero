# Changelog

All notable changes to Omegastar Zero. Versions follow [semantic versioning](https://semver.org).

## v0.3.0

Update from Settings > Server > Updates or with `omzero server update apply`. The database and files upgrade in place on the first start.

### Backend in TypeScript

- Server: the server, the `omzero` CLI and the MCP server are rewritten in TypeScript and run on Bun. The API, the database, the files under `/etc/omegastar-zero` and `/var/lib/omegastar-zero`, the release assets and the update path stay the same.
- Agents: routes, status codes, error codes, the OpenAPI document and the MCP tools are the same as in v0.2.5, apart from the cases listed under Other differences. v0.2.5 desktop apps, CLIs and MCP clients work with a v0.3.0 server, and the v0.3.0 CLI works with a v0.2.5 server.
- CLI: commands, options, exit codes and JSON output are the same. Help and error texts changed, as listed under Messages.

### For module authors

- Modules: server modules are written in TypeScript, in `server/src/modules/<id>/`, and `create-module --kind server` scaffolds one. [Server modules](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/build/server.md) replaces the Rust guide. The `rust` kind and the Rust module template are gone, while service modules, plugins and config APIs work as before.
- Modules: when two modules register the same route pattern, the module registered first serves it. v0.2.5 refused to start.

### Restarts and updates

- Server: restarts and updates keep the listening sockets open, so clients get no refused connections during an update. New connections wait and the new server answers them. A server run as a root service from a versioned release writes the systemd drop-in `/etc/systemd/system/omegastar-zero.service.d/50-listen-store.conf` for this. A rollback to v0.2.5 binds its port as before. The update from v0.2.5 to v0.3.0 still has the short gap, since v0.2.5 keeps no sockets. Later restarts and updates have none.
- Server: under heavy load, requests in the first 3 seconds or so after a start are answered more slowly than later.
- Server: when a very large page (about 4 MiB) is first written, overwritten or restored, the server can pause for about 40-70 ms while its document is built.
- Server: a stop or restart is quick, also with Docs pages open. Event streams end at once, requests in flight on any port get up to 10 seconds to finish, and every open WebSocket gets a close frame. v0.2.5 waited the full 10 seconds while an event stream was open and dropped other WebSockets without a close frame.
- Updates: an update whose unit died before it recorded the outcome no longer stays stuck. The server ends the job at its next start or within two minutes, so `apply` works again. v0.2.5 kept answering 409. For a stuck v0.2.5 update, see Updates in the admin guide.

### Fixes

- Modules: config-API permissions such as `x.tasks:read` can be granted to roles and people, and deleting a config API removes them. v0.2.5 answered 400 `unknown_permission`.
- Modules: permissions that v0.2.5 dropped at restart come back at the first v0.3.0 start.
- Modules: a service module gets every people and group event made after its install or update. v0.2.5 could lose the events of the first seconds after an install.
- Modules: service modules get people and group events in commit order. A change that commits after a newer one is no longer skipped, which v0.2.5 also did. While an older write transaction is open in the server's database, newer events wait for it, and after a minute the server logs a warning naming that transaction.
- Modules: a service module gets each people and group event once across an update, a rollback to v0.2.5 and the update back to v0.3.0.
- Modules: module pages join and leave the sidebar when a module is turned on or off, without a reload.
- Settings: Server lists each service address with its real state (getting a certificate, active, needs attention, or on its own port). It used to say "unknown".
- Chat: a service module removed with its data and installed again gets its chat account back, and a person invited again gets a new account. v0.2.5 failed with "Email is already in use".
- Chat: on phones, a channel opened from the list shows all its messages and scrolls. Long channel names end in an ellipsis.
- Chat: with a topic open on a narrow window or a small laptop screen, the topic panel lies over the conversation instead of squeezing it. The composer tools wrap, and search says "1 result".
- Chat: a channel's name shows in full in its header; the description gives way first.
- Mentions: searching for pages works. v0.2.5 answered 500.
- Passwords: several server starts within a few minutes no longer make the password vault unavailable. The Vaultwarden admin session is kept across starts.
- Passwords: after you delete an item, the next item no longer opens with the delete question, a revealed password or the move form still showing.
- Passwords: the vault proxy refuses every spelling of the Vaultwarden admin path, such as `/vault/%61dmin`. v0.2.5 let encoded spellings through.
- People: after you save your profile, leaving the page within half a second no longer sends you back to your profile.
- People: "Remove photo" shows only for people who have a photo.
- People: the org chart fits a phone screen.
- People: a profile's direct reports no longer show 0 when they load before the person. A long name in a phone's profile header no longer runs under "Back to directory". Deleting a team or department asks in the app's own dialog.
- Passwords: on a phone, an item without a website or username shows no empty label.
- Docs: in the share dialog, a person or group picked after choosing a level such as "Can edit" is added at that level. It used to go back to "Can view" on every pick.
- Docs: leaving Docs gives the browser tab its previous title back.
- Docs: the Info panel opens for a page that has no labels.
- Docs: the home page's "Edited by you" list shows the pages you edited. It stayed empty in v0.2.5.
- Docs: the share dialog's access levels show in full, such as "Can comment".
- Sign: file names with `"` or non-ASCII characters reach the signing engine whole. v0.2.5 refused names with `"` and kept only the ASCII fallback of a name sent as `filename*`.
- Tasks: the board's assignee filter is labeled "Filter by assignee".
- Tasks: the board fits four columns on a 1280-wide screen; more columns wrap onto the next row.
- Tasks: in an empty project, Add a task adds the typed title.
- Notifications: task assignment and status notices no longer show the task title twice in the inbox.
- Uploads: a file name sent as `filename*`, as curl and many clients do, is read. A browser's `%22`, `%0A` and `%0D` in a file name are decoded.

### Messages

- CLI: help screens have a new layout. `Usage:` comes first, then `[options]` and `[command]` instead of `[OPTIONS]` and `<COMMAND>`. Defaults read `(default: …)` and `(env: …)` instead of `[default: …]` and `[env: …]`. On a terminal, long lines wrap at its width.
- CLI: an argument error is one `error: …` line, without the usage line and "For more information, try '--help'." A near miss gets `(Did you mean …?)` instead of the `tip:` lines. Exit codes and output streams are unchanged.
- CLI: help and errors are no longer coloured, so `NO_COLOR`, `CLICOLOR` and `CLICOLOR_FORCE` no longer change the output.
- Errors: system errors read as the runtime words them. For example, `ENOENT: no such file or directory, open '…'` replaces `No such file or directory (os error 2)`, and `connect ECONNREFUSED 127.0.0.1:1` replaces the old "error sending request" chain. Some error details now read as the parsing library words them: malformed JSON bodies, TOML files, database URLs, base64 values, certificates, archives and multipart uploads. Status codes and error codes are unchanged.
- Errors: a 422 body error no longer ends in ` at line L column C`.
- Server: log lines are formatted a little differently, and their error details use the new texts. Scripts that match log text may need a change.

### Other differences

- API: a request path with `.` or `..` segments (also written `%2E%2E`) is resolved before routing, as browsers do. So `/modules/hello/../people/x` now reaches People instead of the hello service, and paths where v0.2.5 answered 400 (`invalid_chat_path`, `invalid_path`) usually answer 404.
- API: request headers reach modules and services sorted by name, and a header sent more than once arrives as one comma-joined value. Where v0.2.5 used the first copy, the joined value counts now. A request with two `Authorization` headers is not signed in (401), and a webhook that sends its `x-kaneo-signature` header twice fails the check.
- API: a lowercase or unknown request method (such as `get`) is refused before it reaches a module, and the body of a GET request is dropped. The chat and sign-in proxies of v0.2.5 forwarded both.
- Server: a HEAD request for a path with a NUL byte (`/a%00b`) is answered like the GET, with the web app. v0.2.5 answered 500.
- MCP: `/mcp` refuses a `Host` header that is not a valid host and port, such as `256.1.1.1` or `h:70000`, with 400.
- Meetings: a meeting token whose header is not base64url, not JSON or not a JSON object is refused, and so is a signing key of length zero.
- Sign-in: an identity token whose payload is a JSON array, or holds a string that is not valid UTF-8, is refused.
- Docs: link previews refuse an answer with both `Transfer-Encoding` and `Content-Length`, a malformed chunk size, or a 101 the server did not ask for.
- Docs: link previews and embeds refuse an IPv6 address with zone id 0 (such as `%0`). They also refuse a host label the URL standard refuses (such as `xn--a`) and a port above 65535.
- Passwords: an `Authorization` header with two spaces after `Bearer` is not passed on to Vaultwarden.
- Server: outbound requests (setup, update checks, ACME) carry a `connection` header, and their header order and case follow Node's HTTP client. Keycloak admin paths encode `:` as `%3A`.
- Builder: a plugin zip whose compressed data points back before its own start is refused with 400, where v0.2.5 read zeros.
- API: a JSON body nested deeper than 127 levels inside an ignored field answers 400 before other fields are checked. For `{"x":[[...200 deep...]],"name":1}` v0.2.5 answered 422 invalid_body for the type error on `name`.
- People: photo uploads read multipart bodies differently. An unterminated `name="file`, a part without headers, 31 extra headers, `Content-Type :` and NUL or CR in a header value are accepted. v0.2.5 answered 400 for those. Padding such as `xx--B`, bare-LF headers and a complete form followed by an over-limit chunk answer 400. So does a body of exactly the size limit. v0.2.5 accepted these.
- Uploads: a part header line without a colon, an obs-folded header, more than 32 part headers and `boundary=b ` with a trailing blank are accepted. v0.2.5 answered 400. An unterminated `name="a` names the field `a`, where v0.2.5 gave no name. A boundary over 70 characters answers 400. v0.2.5 accepted it.
- Server: the TOML time `07:32:60` reads as `07:32:59`, and more than 9 fraction digits are refused. v0.2.5 read the time as given and truncated the digits. An 81-part dotted key is accepted. The writer writes a bare datetime document and an i128. v0.2.5 refused the key and the document and wrapped the i128.
- Server: the plain-HTTP listeners (the internal port and service hosts) speak HTTP/1.1 only. v0.2.5 also answered HTTP/2 with prior knowledge (h2c). HTTPS still offers HTTP/2.
- CLI and server: outbound HTTPS checks certificates against the system's root certificates (or `SSL_CERT_FILE`) plus `NODE_EXTRA_CA_CERTS`, instead of the operating system's own verifier. A private CA that only that verifier trusted, for example through the macOS keychain, may need `NODE_EXTRA_CA_CERTS`. Pinned connections (profiles with a certificate fingerprint) are unaffected.
- CLI and server: outbound requests take a proxy only from `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`. macOS and Windows system proxy settings are not read, and SOCKS proxies are refused.
- Text: where names, titles, emails, labels, search terms and CLI input are trimmed, U+FEFF (byte order mark) is now trimmed and U+0085 (next line) is not. For example, a connection named only U+FEFF is refused with `invalid_name`, and an email that holds U+FEFF is refused. Setup also lowercases non-ASCII letters in domains and emails now.
- Server: the database's TLS files (`sslrootcert`, `sslcert`, `sslkey`) are read when the server starts, so a changed file takes effect at the next restart. With a client certificate and `sslmode=prefer` (or no `sslmode`) over TCP, the connection requires TLS; v0.2.5 went on without TLS against a server that offers none.
- Server: `.pgpass` is read a little differently. Lines shorter than 11 characters and lines with an empty database field are skipped. Ports match as numbers (`05432` matches 5432), and a backslash before an ordinary character is kept.
- Uploads: a multipart part whose headers are not valid UTF-8 (such as a Latin-1 file name) is refused with 400. v0.2.5 took the file without its name.
- CLI: writing into a closed pipe (`omzero … | head`) ends quietly with the command's own exit code. v0.2.5 crashed with exit 101.
- CLI: at a hidden password prompt, Ctrl+D after typing no longer submits (press Enter), and Ctrl+C restores the terminal's echo before it exits with 130.
- CLI: the profile file is written in a different TOML layout. The values are the same, and v0.2.5 reads it.
- Setup: when the server rewrites `server.toml`, a value that holds quotes or a backslash (such as a password) is written as an escaped double-quoted string, not a literal string. Arrays get spaces inside their brackets. Values read back the same, and v0.2.5 reads the new form.
- Sign: uploads up to 20 MiB work, as documented. v0.2.5 refused files over about 2 MiB, the default request limit. A larger file answers 413 `sign_invalid`.
- Sign: after the mail server is removed, Sign goes back to sharing signing links. v0.2.5 kept failing afterward.
- Sign: the signing page host also refuses links that reach an account, settings or admin page once `..` is resolved (such as `/sign/../admin`), with the usual "Nothing here" page.
- Sign: a signing certificate (PKCS#12) whose passphrase holds emoji now opens, and so does a file with extra bytes after it. Files protected with scrypt are refused; no common tool writes them. With an empty passphrase, a file whose integrity check used a zero-length password is refused (v0.2.5 retried that way); files OpenSSL writes with an empty passphrase still open. New certificate files use a 64-byte MAC salt instead of 8 bytes.
- Proxmox: enrollment refuses a certificate with extra bytes after it inside its PEM block, and a certificate block without its END line before another certificate (v0.2.5 accepted both). The pin of every well-formed certificate is unchanged.
- Services: only WebSocket upgrades pass through the service proxy and service hosts. Other upgrade requests (h2c, custom protocols) reach the service as plain requests, and a service that answers 101 to them gives 502 `service_unreachable`.
- Services: a WebSocket client that sends faster than its service reads is closed with 1013 once 64 MiB wait. v0.2.5 slowed it down.
- Services: the proxy no longer negotiates WebSocket compression (permessage-deflate) with the service. An answer whose body is still arriving when the proxy first reads it goes to the client chunked instead of with its Content-Length.
- Services: a WebSocket frame from a service that breaks the protocol closes the client with 1002 and drops the service connection. Examples are a masked frame, a reserved bit, or an oversized or fragmented control frame. v0.2.5 passed the bytes through.
- Services: a status from 600 to 999 from a service reaches the client as 502, and the body of a 205 answer is dropped.
- Chat and connections: a response header the upstream sends more than once (other than Set-Cookie) reaches the client as one comma-joined value. An upstream's final 1xx status is not passed through. Toward the upstream, an empty streamed POST goes with `Content-Length: 0` and an empty streamed DELETE goes without body framing; v0.2.5 sent both as an empty chunked body.
- Meetings: room tokens are the same byte for byte. Checking a token now refuses headers with `alg: none`, `HS512` or `crit` and an `exp` past 2^53, and accepts a signature with `=` padding.
- Builder: plugin bundles are read more strictly. A zip with bytes before or after it (a self-extracting stub, an appended signature) is refused with 400 `invalid_spec`. So are a tar.gz with garbage after the archive or a damaged gzip trailer, and a folder entry that carries data. A zip with inconsistent end-record counts, which v0.2.5 refused, now opens.
- Docs: turning a very large Markdown document (about 1 MB) into a page can briefly use up to about 400 MB of memory, about twice what v0.2.5 used.
- Docs: an agent or API edit can replace text right next to where someone types. The typed characters can then land on the other side of the new text or take its formatting. No characters are lost.
- Docs: in History, compare may group the words of an edit differently; the change is the same. A block that needs more than 500 word edits shows as one removal and one addition.
- Docs: pasted HTML no longer ignores inline styles after a CSS comment, so `/* note */ font-weight: bold` now reads as bold.
- Docs: misnested or invalid pasted HTML is read by the HTML5 rules, as browsers read it. Well-formed HTML reads as before.
- Docs: link previews decode every HTML entity in a page's title and description, such as `&rsquo;`.
- Server: over HTTP/2, a header value that starts or ends with a space, such as `Authorization: Bearer ` with an empty token, is answered as in v0.2.5. For this the server reads HTTP/2 itself. That costs about 6% of HTTP/2 throughput on one connection, and a large upload on a single HTTP/2 stream can run at about half speed on a local network.

### Known issues

- After a rollback to 0.2.5 and an update back within a few minutes, Passwords and adding people can fail for up to about 5 minutes, then recover by themselves. No data is affected. 0.2.5 had this on every restart.

## v0.2.5

Update from **Settings → Server → Updates** (v0.2.4 servers), or run the installer as for v0.2.4.

### Fixes

- Desktop app: the macOS app builds again. Two Settings files had names that differed only in letter case, which macOS treats as the same file, so v0.2.4 shipped without the Mac app.

## v0.2.4

To upgrade a v0.2.3 or older server, run the installer once more, as [Upgrade](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/upgrade.md#v023-to-v024) describes. From v0.2.4 on, update from **Settings → Server → Updates**.

### Updates

- Server: **Settings → Server → Updates** shows the version the server runs, the latest release with its notes, and the last check. **Check now** looks at once. **Update now** installs the latest release without SSH or `npx`. See [Updates](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/admin/updates.md).
- Server: it checks GitHub Releases every 6 hours (Off, or every 1 to 24 hours). Every admin gets a notification and a line at the top of the app, once per new version. `OMZ_RELEASE_BASE` and `OMZ_RELEASE_API` point it at a mirror, as for the installer.
- Server: **Update now** downloads `SHA256SUMS` and the platform's `omzero-<target>.tar.gz`, and checks the archive. It unpacks the binary, web app and progress view next to the running release, switches with one rename and restarts. When the new version does not answer within 2 minutes (`OMZ_UPDATE_HEALTH_SECS`), the server goes back to the previous release by itself and records why. The app shows each step: downloading, verifying, restarting, done or rolled back.
- Server: **Install updates automatically** (off by default) installs a new release in the hour after the maintenance window, 03:00 server time by default.
- Server: only newer releases of the same major version install from the app. A release marked `manual` in its new `update.json` asset, or with `manual_upgrade` in its notes, or with a `min_from` above the running version, says why and needs the installer. `scripts/release.sh --manual` and `--min-from` set it.
- Server: checks, updates, rollbacks and settings changes are audited (`server.update.check`, `.apply`, `.done`, `.rolled_back`, `.failed`, `.settings`). New notification kind `server.update`, with its own switch under Notifications.
- Server: the installer now keeps releases in `/usr/local/lib/omegastar-zero/versions/`, with `current` and `previous` links, and links `/usr/local/bin/omzero` and the web app through `current`. It also writes `omegastar-zero-update.service`, the one-shot unit that switches, restarts and rolls back. The daemon starts it as root, as it already runs: no sudoers or polkit rule.
- Agents: `omzero server update status|check|apply|settings [set]` and the MCP tools `server_update_status`, `server_update_check`, `server_update_apply`, `server_update_settings` and `server_update_settings_set`. `apply` follows the update through the restart.
- Web app: every answer carries the server's version (`x-omz-version`), and open tabs also ask `/healthz` every minute and while the server restarts. When the version changes, a tab says *Omegastar Zero was updated, reloading…* and reloads to the new web app; drafts survive. A tab older than the server reloads at once.
- Desktop app: it checks for a new version every 6 hours. **Update now**, in Settings → About and the command palette, downloads, installs and relaunches it. The app offers the update when its server runs a newer version.
- CLI: `omzero self-update` installs the latest release's `omzero` for your platform after checking `SHA256SUMS`; `--check` only looks.
- CLI: every command prints one line when the server is newer than the CLI.

### Delete everywhere

- People: Edit my profile and the profile page have **Remove photo**. It asks first, then the initials show again (`people.photo_delete`). You can remove your own photo, and people with People write can remove anyone's.
- Notifications: Settings, Notifications lists the phones that get your pushes, with **Remove** on each, so a lost phone can be dropped (`notify.device_list`, `notify.device_remove`). The phone you are on is turned off with its switch above the list.
- Builder: **Delete layer** in Layout and pages deletes an audience layer after asking (`platform.layout.overlay_delete`). A layer that was never saved goes without asking.
- Builder: archived APIs are listed apart under APIs, with **Restore** and **Purge**. Restore saves the stored spec again, so the API is live with its records as they were (`platform.apis.update`). Purge drops the table and every record in it, so it asks for the slug, typed (`platform.apis.delete` with `?mode=purge`). An archived API's editor has Purge too.
- Settings, Server: service addresses can be added, changed and removed (`server.hostnames.set`, `server.hostnames.remove`). Remove asks first. The list shows even when no service has an address yet.
- Chat: new operations `chat.channel_archive` and `chat.channel_unarchive`, as `omzero chat channel-archive <id>`, `omzero chat channel-unarchive <id>` and MCP tools, for `chat:admin`. They run as the chat owner account, so an admin can archive a channel they are not in, and each one is audited. Unarchive uses Zulip 11's `PATCH /streams/{id}` with `is_archived=false`. Chat admins see **Archive** in a channel's header; it asks for the channel's name, typed. An archived channel keeps its messages. **Archived channels** in the **+** menu next to Channels lists them for chat admins (`chat.channels_archived`, also `omzero chat channels-archived`), each with **Unarchive**, and the channel list refreshes after. See [contract/chat.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/chat.md).
- Tasks: admins delete a project from its page or from its card in Projects. The dialog asks for the project's key, typed, because every task in it goes too (`tasks.project_delete`, now `tasksApi.removeProject`).
- Tasks: a workspace label can be renamed, recoloured and deleted (`tasks.label_update`, `tasks.label_delete`; Edit labels under a task's Labels). The tasks that carry it change with it, and deleting it takes it off every task. The list says how many tasks carry each label, and so does the delete confirm.
- Tasks: a task shows its links, and Remove takes one off (`tasks.link_remove`). Before, links could be added through the API but not seen or removed in the app.
- Docs: after asking for access to a page, Withdraw request takes the request back while it is still pending (`docs.access_request_withdraw`). Only the person who asked can withdraw it.
- Docs: Remove name takes the name off a named version (`docs.revision_unname`). The version stays in the history with its number and content.
- Connections: Withdraw on your own pending access request takes it back (`connections.request_withdraw`). A request already approved or denied answers `409 request_already_decided`.
- Builder: a plugin version that is not the current one can be deleted from the plugin drawer (`platform.plugins.version_delete`). The current version answers `409 version_current`.
- ERP: suppliers, customers and items can be deleted while nothing in the books uses them. The operations are `erp.suppliers_delete`, `erp.customers_delete` and `erp.items_delete`; in the app, **Delete** on their page asks for the id typed. Once a document names one, the delete answers `409 erp_linked` and says to disable it instead, which the app then offers. Disable and Enable are on each page too.
- ERP: the app has a Customers tab, and `erp.customers_update` changes or disables a customer, which before could only be created.
- ERP: draft purchase orders, bills and invoices can be deleted with `erp.pos_delete`, `erp.bills_delete` and `erp.invoices_delete`, and **Delete** on the draft after a confirm. Submitted ones are still cancelled, and deleting a submitted or cancelled one answers `409 erp_not_draft`.
- ERP: `erp.comments_delete` deletes a comment on a document: your own, or anyone's with `erp:admin`. The app has no comments view, so it is in the API, MCP and CLI only.
- Services: `services.backups_list` lists the backups kept on the server and `services.backup_delete` deletes one. **Settings → Modules** lists them for admins, each with Delete. Module ids and file names are checked, so a request cannot reach outside a module's backup folder.
- Services: `services.secret_unset` forgets the value set for a service module's declared secret, and the module restarts with a newly generated one. The app shows no service secrets, so it is in the API, MCP and CLI only.
- Passwords: admins can take someone out of the Shared vault (`passwords.shared_remove`) or make an admin of Shared a plain member again (`passwords.shared_admin_remove`). They can also unenroll a vault account with all of its own items (`passwords.unenroll`). All three are under the new **Access** button in Passwords. The last admin of Shared cannot be removed. When its only owner steps down, another admin becomes its owner.
- Procurement: the add-on image is now `omz-procure:0.2.4`. Request types, queues, webhooks, vendor sites, tax forms, punchout catalogs and request documents can be deleted. So can draft requests, draft purchase orders made by hand, departments, categories, GL accounts and locations.
- Procurement: a record still in use answers `409` with what uses it and what to do instead: deactivate, archive or cancel. Every delete is a REST `DELETE`, an MCP tool marked destructive (such as `procure_vendor_sites_delete`), an `omzero procure …` command and a button in the Procurement pages.
- Procurement: a server with the add-on installed moves it to the image the catalog pins when it starts, and `omzero modules update procure` does the same.
- Every delete above is written to the audit log.

### Fixes

- Passwords: deactivating or deleting a person now really disables or deletes their Vaultwarden account. The admin calls went out without a JSON body. Vaultwarden 1.37 routes them only with JSON, so it answered 404 and the account stayed enabled, and the deactivation or delete only logged a warning.
- Passwords: OMZ now sees which Vaultwarden accounts are disabled. It read `_status`, which Vaultwarden 1.37 never sets to disabled, and now reads `userEnabled`. A deactivated person shows as disabled in the members list, enrolling enables a disabled account again, and handing over the Shared vault skips disabled accounts.

## v0.2.3

To upgrade a v0.2.2, v0.2.1 or v0.2.0 server, follow [Upgrade](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/upgrade.md#v022-to-v023): run the installer again.

### Fixes

- People: people can be deleted, with **Delete person…** on a profile, in a person's row menu and under **Show inactive**.
- People: a delete removes their account, chat and vault accounts, emails, invite links, photo and team places, after you type their name or email. What they made stays; Docs shows **Deleted user** as its author. It refuses yourself (`409 self`) and the last active admin (`409 last_admin`) and needs `people:admin`. It is audited as `people.delete` with no personal data.
- People: `people.delete` (`DELETE /api/v1/people/{id}`) is also `omzero people delete <person>` and the `people_delete` MCP tool. Service modules get `person.deleted`. Migration 8023 lets deletes through Docs.

## v0.2.2

To upgrade a v0.2.1 or v0.2.0 server, follow [Upgrade](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/upgrade.md#v021-to-v022): run the installer again, then install Sign if you want it. Invite links and extra emails need no setup.

### Fixes

- People: adding a person with Department set to "No department" no longer fails with "1 to 100 characters and cannot contain a slash". The form leaves out an unset department and a blank job title. The server treats a blank `department` or `title` as none, so the API, `omzero people create` and the `people_create` MCP tool accept them too. Creating a person also takes `department_id`, as editing one does; it wins over `department`, and an id that is not a department answers `400 unknown_department`. A blank team or department name now says "A name is required", apart from the too-long and slash messages.
- Runtime: `omzero server runtime restart`, `reconcile` and setup report a service healthy only once its rollout is done. The Deployment must have the new generation with every replica updated, ready and available. No old pod may be left or terminating. Its Service must send only to the new pod. Before, the old pod could answer the health check, so a restart reported done before the new pod was up.
- Installer: releasing the leftover Traefik service no longer prints kubectl's `service/traefik patched`. The installer says `Released Traefik's leftover service` and shows kubectl's output only when the release fails.
- Setup: a refused connection string or certificate says what to check under its field again. v0.2.1 showed that advice above the form, for example "Check the host, port, user and password, and that the database accepts connections from this server." A database step that fails after it starts ends its detail with the same advice. The wizard's brand is a banner landmark.
- Forms: a refusal that starts with an email address or a domain keeps its case, and hints meant for API callers ("Reload the resource and try again.") stay out of forms.
- ERP: moving an existing install to a new pinned image, such as `omz-erp:16.63.0-2` to `16.63.0-3`, pulls the image while the old pod runs. The migration then runs once, in the new pod. Before, the migration could start in the pod being replaced. A failed migration keeps the old image recorded, so the next start migrates again.

### Forms

Every form in the app, and in plugins, is built on one shared form.

- Nothing typed is lost. A form keeps its values as a draft in the tab, per form and record. After a failed save, Try again, a reload, Back or a dialog that closed, it comes back filled. A successful save, Cancel or Discard forgets the draft, and a restored draft says so with a Discard button. Passwords, tokens, API keys, client secrets, one-time codes, private keys and the `.p8` key are never stored; a chosen file keeps only its name.
- Checks run on the form page before anything is sent: required fields, lengths, formats and ranges. They are written to match the server's own rules. Each module's `rules.ts` names the Rust function it mirrors, and tests read the Rust source so they cannot drift. Errors show in red under their fields, with `aria-invalid` and `aria-describedby`; the focus moves to the first one, and long forms list them at the top.
- Every field says Required or Optional next to its label, read from the same rule that checks it, and required controls carry `required` and `aria-required`. A field needed only for some choices (a password you type yourself, a header name for header sign-in) changes its mark with the choice.
- A refused save shows on the same form with every value kept: the server's reason under the field it names, anything else above the form. Validation failures across People, Access, Docs, Tasks, Proxmox, ERP, setup, Settings, Connections, Notifications, Meetings and platform records now answer `400` with `error.fields` naming the body field. The app shows them on that field. Unknown departments, teams, managers and leads moved from `404`, `409` or `403` to `400` with their field. So did a taken Docs space key, unknown task labels and an inactive assignee. Their codes did not change.
- Lists of things you can create end with "Add new …". In People, that is departments, teams and managers; in Access, groups and roles. The same goes for Docs spaces, Tasks projects and labels, ERP suppliers, customers and items, password collections, chat channels and record references in built APIs. In Docs sharing, it covers people, departments, teams and roles. The entry opens a small create form, picks what it created and leaves the form behind as it was. It shows only to people who may create one, and works with the keyboard and screen readers.
- Dialogs start at the first field a person can type in, past hidden, disabled and collapsed inputs. A dialog that deletes something is an `alertdialog` with a description. It can ask for a typed confirmation: the button stays off until the key is typed, and what is typed is never kept in a draft. Deleting a Docs space uses it.
- Plugins get the same form from SDK 1.2 (`useForm`, the fields, `FormDialog`, `FieldLabel`, `useCreateEntry`); their drafts are kept apart per plugin. See [the SDK guide](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/build/sdk.md#forms).

### People

- Invite links. Adding a person without a password answers with one link, `https://<server>/join/<token>`, and the Add person page shows it with a Copy link button. The link opens a page that says who invited them to which server and shows their email, which they can edit when the admin allows it. It asks them to choose their own password. Then they are signed in, offered a passkey, and land in the app. Without a domain the link uses the server's address.
- A link works once and expires after 7 days, or 1 to 30 as the admin chooses. A used, expired or withdrawn link says so. **Copy invite link** in a person's row or profile makes a new one and stops the old one; **Withdraw invite link** stops it. The directory shows **Invited**, **Invite expired** or **Joined**.
- The server stores only the SHA-256 of a link's token. The one-time password the link carries is derived from the token and never stored, by the server or by Keycloak, so an old link signs nobody in. Making, accepting and withdrawing links are audited without the link.
- New operations `people.invite`, `people.invite_revoke`, `people.invite_open` and `people.invite_accept`, as `omzero people invite <person>` (prints the link), `omzero people invite revoke` and the `people_invite*` MCP tools. `<person>` is an id or any of the person's emails.
- More than one email per person. One is primary: notifications, the ERP, Sign and the bundled services use it, and it is the account's username. Every email signs in with the same password and finds the person in search.
- An email belongs to one person, primary or not; anything else is `409 email_taken`. Admins and the person themself add and remove emails and choose the primary one on the profile and under Edit my profile. Existing people keep their email as the primary one.
- New operations `people.emails`, `people.email_add`, `people.email_remove` and `people.email_primary`, as `omzero people emails` and `omzero people email add|remove|primary`, and MCP tools. People answers carry `secondary_emails`, `joined_at` and `invite`. Migration 4001 adds `omz.people_emails`, `omz.people_invites` and `omz.people.joined_at`.
- Keycloak keeps the other emails in the admin-only user attribute `secondary_emails`; sign-in falls back to the account that holds the typed email there. Passkey and Google sign-in still match the primary email. See [contract/people.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/people.md).

### Sign

- Sign, a new module: put PDFs out for electronic signature from the app, `omzero sign` and MCP (`sign_*` tools). The engine is Documenso Community Edition v2.23.1, run unmodified from its official image on K3s with a database of its own; an admin installs it with `omzero sign admin install`.
- Sign: upload a PDF and add recipients who sign, approve, view or get a copy, in parallel or one after the other. Place signature, initials, name, email, date, text, number, checkbox, radio and dropdown fields in the app's own editor. Send, follow each recipient's status and the audit trail, remind by email, void, and download the original, the signed PDF and its signing certificate.
- Sign: every person signs documents out as themselves. The server makes each one an account and token in the engine and keeps the token, so the audit trail names the real sender.
- Sign: three kinds of link, each with a Copy button. A signing link per recipient can be sent anywhere without email, and anyone can open a template's public link to fill in and sign. A share link to a completed document's signed PDF expires and can be revoked.
- Sign: completed documents carry a digital signature from a certificate made for the server on install. Admins can bring one from a certificate authority with `omzero sign admin certificate-set`. The server keeps a copy of each signed PDF and certificate.
- Sign: the sender gets a notification when a recipient opens, signs or declines, and when everyone has signed. Open Sign screens update live.
- Sign: email is optional. With an SMTP server set through `omzero sign admin reconfigure`, the engine mails recipients their links and reminders.
- Sign: `omzero services backup --id sign` and `restore` back up and restore the engine's database.
- Sign: recipients open their links on the Sign host, `sign.<domain>` or a port of its own without a domain. Behind a port forward or a proxy, admins give the address recipients reach with `omzero sign admin reconfigure`.
- Sign: a voided document's signing link tells the recipient it was voided.
- Sign: a share link's Copy button names its visible words for screen readers.

## v0.2.1

To upgrade a v0.2.0 server, follow [Upgrade](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/upgrade.md#v020-to-v021): run the installer again, then turn on Proxmox and set the default sidebar if you want them.

### Fixes

Fixes found testing v0.2.0 upgrades and fresh installs.

- Upgrade: the server no longer stays in `starting` when `server.toml` still holds the v0.1.1 service addresses (`http://127.0.0.1:8180`, `8280` and `8380`). On start it drops them, looks the services up on K3s and saves the new addresses. The upgrade guide loses the step that deleted them by hand.
- Installer: upgrading a server that was set up before waits for no pairing code. It no longer ends with `the server wrote no pairing code … deadline has elapsed`. A fresh install waits up to 15 minutes for the first start and says every 30 seconds that it is still waiting.
- Docs: a v0.1 space key such as `eng-docs` opens the space it was converted to, in the API, `omzero docs`, search filters and `docs.resolve`. An old `/app/docs/<key>` link opens the home page, or the first top-level page.
- CLI: answers that are files, such as `omzero docs page export --format zip`, are written byte for byte instead of as text, so the zip opens. On a terminal the CLI asks for a redirect to a file.
- ERP: a person whose email is the one ERPNext gives its built-in Administrator (`admin@example.com`) gets an ERP user of their own; Administrator's placeholder email moves aside. The ERP image is `omz-erp:16.63.0-3`. ERP errors no longer show an unrelated "has no roles" notice instead of the real reason.
- Sign-in page: everything sits inside one `main` landmark, which fixes the axe `landmark-one-main` and `region` findings.
- Installer: K3s runs without its bundled Traefik and service load balancer, which took ports 80 and 443 from the server, so a domain never got its Let's Encrypt certificate. A K3s that already runs them restarts once without them.
- Install guide: the database role is created with `CREATEROLE` and `CREATEDB`, which Tasks and the service modules need.
- Runtime: `omzero server runtime restart` and `reconcile` asked for while another rollout runs wait their turn and then run, instead of answering `409 rollout_running`. `server runtime show` lists the waiting ones under `rollout.queued`. The upgrade guide restarts Vaultwarden and Zulip without a wait loop.

### Proxmox

- New module, off by default: live monitoring of Proxmox VE 8 and 9 clusters and standalone hosts. The daemon reads each host's own API with a read-only token. Nothing runs on the hosts and no metrics are stored.
- One command adds a cluster. `omzero proxmox enroll-code` prints a `curl … | bash` line to run as root on any node. It makes the read-only `OMZMonitor` role, the `omz@pve` user and its token, and sends them back with every node's certificate fingerprint, which the server pins. `--remove` undoes it on the host.
- Nodes, guests and storage update every 5 seconds over server-sent events.
- Disks with SMART health, ZFS pools, HA, quorum, pending updates and backups are read every minute or every 15 minutes.
- History for an hour up to a year comes from the hosts' own round-robin databases. Tasks with their logs, the journal and the cluster log are read when asked.
- Alerts cover offline nodes, unreachable hosts, lost quorum, high CPU and memory, full storage, failing disks, degraded pools and failed backups. Thresholds and a sustain window are settings. Admins are notified when an alert opens and when it clears.
- Every operation is an MCP tool and an `omzero proxmox` command. See [Proxmox](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/modules/proxmox.md).
- `omzero` prints one-line text fields of a single answer in full, so links and commands are not cut.

### Sidebar

- Pressing More opens the rest of the sidebar in place, indented under More like a file tree, instead of a menu. Pressing it again closes it, and each person's choice is kept on the device. On a phone the tab bar shows the first four pinned pages, and More opens the full list above it.
- Admins set the default sidebar under **Settings → Default sidebar**. They choose which modules are pinned and which wait under More, and in what order, by dragging or from the keyboard. A preview shows the result as they go. Until an admin saves one, Tasks, Chat and Docs stay pinned.
- Everyone can arrange their own under **Settings → Sidebar**. A personal layout always beats the default, and a module it does not name goes where the default puts it. **Reset to default** drops it.
- New `ui` module with the operations `ui.sidebar_get`, `ui.sidebar_default_get`, `ui.sidebar_default_put`, `ui.sidebar_personal_get`, `ui.sidebar_personal_put` and `ui.sidebar_personal_delete`, as `omzero ui sidebar …` commands and `ui_sidebar_*` MCP tools. Layouts are stored in `omz.ui_sidebars` (migration 16000). See [contract/ui.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/ui.md).
- The sidebar shows only the pages a person may open, whatever a layout lists.

## v0.2.0

To upgrade a v0.1.1 server, follow [Upgrade to v0.2.0](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/upgrade.md). The database user now needs `CREATEROLE` and `CREATEDB`. The pods must reach the database. Meetings need UDP port 10000, plus TCP port 3478 when TURN is on.

### Runtime and K3s

- Keycloak, Vaultwarden and Zulip run on a single-node K3s cluster next to the daemon. K3s is the only runtime.
- The installer installs K3s when the machine has none. For a cluster that already exists it takes `--k3s-config` and `--namespace`.
- One runtime interface starts, stops, health-checks, runs commands in, reads logs from and replaces every container the server manages. Setup, chat setup, upgrades, the task engine, the ERP, Meetings and add-on modules all go through it.
- Each service is a Deployment with one replica and the `Recreate` strategy. It gets a Secret for its passwords and keys, a volume claim where it keeps data, and a `ClusterIP` Service. A `NodePort` Service is used only with `access = "node_port"`. Service links are off, containers keep their image entrypoint, and every Deployment has a readiness probe. `deploy/k3s/` holds the manifests the server applies, and a test fails when they drift from the code.
- Image versions are pinned per release in one place. On every start the server compares each service with what this release wants, and replaces only the ones that changed. It pulls the new image first, so a failed pull leaves the running service alone. `omzero server runtime show` reports the last rollout.
- New `server.runtime` operations: `omzero server runtime show`, `logs`, `reconcile` and `restart`. Bundled services that stopped are started again on their own.
- Health checks use the configured service URLs, with a separate Keycloak health URL (`keycloak_health_url`).
- The push bouncer's listen address and the URL Zulip reaches it at are configurable in the `[bouncer]` table.
- New `[services] internal_port` setting (default 7480) moves the daemon's internal plain HTTP listener, which modules and engines call. On K3s the daemon also serves it on its pod-facing address, never on `0.0.0.0`.
- Module and engine databases get the same TLS as the server's own connection, written the way each engine's database driver expects.
- Engines can back up and restore their own data: `omzero services backup --id <id>` and `omzero services restore`.
- New guide: [K3s](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/k3s.md), with requirements, the objects the server creates, settings and how pods reach the database.

### Domain, certificates and Google sign-in

- A domain can be added, changed or removed after setup, without a restart. Use `omzero server domain check`, `set` and `remove`, the same operations over the API and MCP, or **Settings → Server** in the app. `check` is a read-only preflight of DNS and port 443 that says what to fix, and `set` refuses with the same advice until it passes.
- Google sign-in can be turned on, changed or off after setup: `omzero server google set --client-id <id>` and `remove`.
- Certificates: one per name, your own certificate with `omzero server certificate set --cert <pem> --key <pem>`, and your own ACME server with `[acme] directory` and `ca_root`.
- The pinned self-signed certificate is kept across restarts, upgrades and address changes, so paired clients keep working. `omzero server certificate rotate-pinned` replaces it on purpose.
- Services such as the ERP can get a host of their own, `<prefix>.<domain>`: `omzero server hostnames set`.
- A CLI profile saved for the server's address follows the server to its domain once the domain has a trusted certificate.
- Local root access: `sudo omzero …` on the server runs any server command without signing in, through a token only root can read. The audit log records these changes as `local_root`.

### Identity: passkeys, passwords and recovery

- Passkeys on servers with a domain, through Keycloak's own WebAuthn support. Add one after signing in with a password, then sign in with the passkey alone. The password can then be removed. Passkeys can be renamed and deleted, and the last way to sign in cannot be removed. Without a domain the API says why passkeys are off (`no_domain`).
- The desktop and phone apps and the CLI hand passkey and Google sign-in to the system browser. They pick up the session when it is done, as in `omzero login --passkey` and `omzero login --google`.
- People can change their password, set one on a passkey-only account, or remove it: **Settings → Security** in the app, `omzero account password`, `omzero account passkeys`.
- Admins can reset someone's password to a temporary one, which must be changed at the next sign-in, and clear their passkeys. From a computer that is `omzero access user-password-reset`. On the server as root it is `sudo omzero admin reset-password <email>` and `sudo omzero admin clear-passkeys <email>`. An only admin who is locked out can get back in this way.
- Access: group members are added with the shared people search, which also finds accounts without a People profile. Custom roles show the module permissions they grant.

### App navigation and mentions

- The sidebar puts Tasks, Chat and Docs first, with everything else under **More**. On a phone the tab bar has the same four entries. The first screen is the first of Tasks, Chat and Docs that is set up.
- One people picker for every person chooser in the app, and one `@` mention input. Typing `@` in the Docs editor, Docs comments and task text offers people, and the text stores `@[Name](person:<id>)`.
- `mentions.search` finds people, Docs pages and tasks the caller may see; modules add kinds of their own. `mentions.notify` tells the people a text mentions.
- The plugin SDK (1.1.0) exports the people picker, the mention input and the mentions API.
- Accessibility fixes in the shell, the pickers and the mention list, checked with axe in light and dark themes.

### Meetings

- New Meetings module on a bundled Jitsi Meet server, at `meet.<domain>`. It needs a domain. Setting a domain turns it on unless `--no-meetings` is given, and removing the domain turns it off.
- Rooms with shareable links at `/meet/<room>`, live, scheduled and ended rooms, invites, guests, and calls inside the app. Room tokens name the caller and last one hour.
- Chat's video call button opens a Meetings room.
- `omzero meet enable`, `disable` and `status`. `status` checks UDP port 10000 and, with TURN, TCP port 3478, and names a port the firewall keeps closed with the command that opens it.
- Permissions `meet:read`, `meet:write` and `meet:admin`; members can read, create and join meetings. A Meetings switch in **Settings → Server**.

### Tasks

- New Tasks module: projects of tasks on a board or a list, with comments, labels, links, start and due dates, assignees and mentions. It ships off.
- The work is done by the Kaneo task engine, which the server runs as a service with its own database and login. People never see Kaneo's screens; the server checks permissions and calls the engine as the person who asked, so the history names the real person.
- Every active person gets an engine account, kept in step with People. Changes come back from the engine as live updates, and mentions and assignments become notifications.
- The server's database user needs `CREATEROLE` and `CREATEDB` to make the engine's database. Without them `omzero tasks admin-status` says which privilege is missing.

### ERP

- New ERP module on a bundled ERPNext 16 server: purchase orders, bills, invoices, payments and approvals, with suppliers, customers, items and reports.
- Each person with an `erp:*` permission works in the ERP as themselves, so the books record who created, submitted or paid each document. ERPNext's own screens sign in through the server.
- `omzero erp admin install` sets the books up in the background; there are no books until an admin runs it. Notices reach the owner when someone else submits or pays their document.
- ERP backups and restores go through `omzero services backup --id erp` and `restore`.

### Procurement

- An add-on catalog: `GET /api/v1/services/catalog`, `omzero modules install <id>`, and an **Add-ons** group under **Settings → Modules**.
- The Procurement add-on (`procure`) installs from the catalog: purchase requests with approvals, a default "Purchase request" type, and about 200 operations as MCP tools and `omzero procure` commands.
- Add-on modules that ship as images run on K3s like the bundled services, with their variables in a Secret.

### Docs

- Docs is rebuilt. Pages are edited live by several people at once, with carets and names, offline edits that merge on reconnect, and the desktop and phone apps editing over the pinned certificate.
- A personal space for everyone, `~name`, which only its owner sees.
- Team spaces with uppercase keys, icons, home pages and archiving. A server admin can undo a deletion.
- Access per space and per page: `view`, `comment`, `edit` and `admin` for everyone, people, departments, teams, groups and roles. Pages can be restricted and unrestricted, and people can ask for access.
- Inline comments that stay on their text, replies, reactions, and mentions that notify once.
- Automatic and named versions, with word diffs and restore.
- Labels, backlinks, page links and includes, templates, and attachments up to 64 MiB.
- Markdown, HTML, print and zip export. Watch notifications, and a page tree that stays current across tabs.
- Search over titles and text with stemming, phrases and exclusions, typo-tolerant title matching when the database has `pg_trgm`, and filters by space, label, author and date. Pages you cannot open never show.
- Agents edit pages block by block (`docs.page_ops`) or whole (`docs.page_content_put`), guarded by `base_rev`, and read pages as Markdown with block ids.
- v0.1 Docs data converts on its own when v0.2.0 first starts, keeping page, comment and attachment ids. Space keys become uppercase, and the old keys still work. v0.1 attachment links keep working.
- New guide: [Docs](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/modules/docs.md).

### Agent surface: MCP and CLI

- Every operation of every module is an MCP tool and an `omzero` command. New ones come from Tasks, Meetings, the ERP, Procurement and Docs, and from the server's domain, certificate, Google, hostname and runtime settings.
- MCP tools carry hints: read-only for `GET`, destructive for `DELETE` and for operations marked `x-omz-destructive`, idempotent for `PUT`.
- An empty body on an operation that takes none is ignored.
- Docs has 82 operations. A test fails when a Docs route has no operation id, summary, description or correct hint, or when an operation is missing from the MCP guide.

#### Docs API changes for raw HTTP callers

Operation ids from v0.1 keep their meaning, so `omzero docs …` commands and MCP tools keep working. Some paths changed:

| Operation | v0.1 | v0.2 |
|-----------|------|------|
| `docs.page_list` | `GET /spaces/{key}/pages` | `GET /spaces/{key}/tree` |
| `docs.page_create` | `POST /spaces/{key}/pages` | `POST /pages`, with `space_key` in the body |
| `docs.page_update` | `PUT /pages/{id}` (content) | `PATCH /pages/{id}` (title, icon, width, status). Content goes to `docs.page_content_put`, `PUT /pages/{id}/content`; a raw `PUT /pages/{id}` answers `405`. |
| `docs.revisions_list` | `GET /pages/{id}/revisions` | `GET /pages/{id}/versions` |
| `docs.revision_restore` | `POST /pages/{id}/revisions/{version}/restore` | `POST /pages/{id}/versions/{n}/restore` |
| `docs.comment_resolve` | `PUT /pages/{id}/comments/{comment_id}` | `POST /comments/{id}/resolve` |
| `docs.favorite_add`, `docs.favorite_remove` | `PUT`, `DELETE /pages/{id}/favorite` | `PUT`, `DELETE /pages/{id}/star` |
| `docs.recent_list` | `GET /me/recent` | `GET /recent` |
| `docs.favorites_list` | `GET /me/favorites` | `GET /starred` |
| `docs.trash_restore` | `POST /trash/{id}/restore` | `POST /pages/{id}/restore` |
| `docs.trash_purge` | `POST /trash/{id}/purge` | `DELETE /pages/{id}/forever` |
| `docs.templates_list` | `GET /spaces/{key}/templates` | `GET /templates?space={key}` |
| `docs.template_create` | `POST /spaces/{key}/templates` | `POST /templates` |
| `docs.template_use` | `POST /templates/{id}/pages` | `POST /templates/{id}/use` |
| `docs.attachment_get` | `GET /attachments/{id}` | `GET /attachments/{id}/content`. The old path still serves the file. |

Paths are under `/api/v1/docs`.

### Fixes from the v0.1.1 deployment report

Running the bundled services on K3s:

- Runtime interface in front of the containers, used by chat setup, upgrades and add-on modules: done, see Runtime and K3s.
- Configured service URLs used everywhere, with a separate Keycloak health URL: done.
- Configurable push bouncer listen address and public URL: done, `[bouncer] listen` and `url`.
- Shipped manifests, and an installer that takes the cluster's credentials file and namespace: done, `deploy/k3s/`, `--k3s-config` and `--namespace`.
- `ClusterIP` services, or restricted node ports: `ClusterIP` is the default; node ports only with `access = "node_port"`.
- Pinned image versions rolled out on upgrade: done.
- The server now makes the pod changes the report made by hand. These are one replica with `Recreate`, service links off, arguments instead of commands, readiness probes, the four Zulip containers in one pod with the hostname `omz-chat`, and passwords in Secrets. The command shim, the port forwards and the dummy interface are no longer needed.
- `pg_hba.conf` access for the pod network is documented. So is K3s in an unprivileged LXC container: `nesting=1,keyctl=1`, `/dev/kmsg`, the open-file limit, `KubeletInUserNamespace` and the kube-proxy conntrack settings. See [K3s](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/k3s.md) and [Upgrade to v0.2.0](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/upgrade.md).

Everything else, by the report's numbering:

1. Upgrades skip the bundled services: fixed. Each start brings the services to the images this release pins.
2. No way to change or reset a password: fixed. People change their own; admins reset others' from the app, the CLI, MCP, or as root on the server.
3. No way to add a domain or Google sign-in after setup: fixed, with `omzero server domain` and `omzero server google`.
4. The backup docs disagree: fixed. The home page and the architecture page now name the same backup set: the database, `/etc/omegastar-zero`, `/var/lib/omegastar-zero`, the Vaultwarden data and the chat uploads.
5. The browser install page is a dead end: fixed. It has a **Continue here** button.
6. Wrong address on private networks: not changed in this release. Pass `--public-ip` to the installer, or set `OMZ_PUBLIC_IP`.
7. Database encoding not checked: fixed. Setup refuses a database that is not UTF-8 with `database_not_utf8` and says how to create one.
8. Passwords on the command line: fixed. Services read their secrets from K3s Secrets.
9. The login must look like an email: documented. The install guide says it need not be a real mailbox and that setup sends no mail.
10. Using your own certificate: documented, and `omzero server certificate set` loads one without a restart.
11. Running in LXC: documented for K3s in [Upgrade to v0.2.0](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/upgrade.md).
12. Chat search on an external PostgreSQL: documented in [Chat](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/modules/chat.md).
13. Real memory use: not changed in this release. The requirement stays at 8 GB.
