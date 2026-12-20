# Changelog

All notable changes to Omegastar Zero. Versions follow [semantic versioning](https://semver.org).

## v0.3.1

v0.3.1 fixes problems found in v0.3.0. Update from Settings > Server > Updates or with `omzero server update apply`, from v0.3.0 or from v0.2.5. See [Upgrade](docs/upgrade.md).

### Fixes

- API keys: a key made on v0.3.0 with the Member or Guest scope keeps what the role grants. Turning a module off and on, updating it, or a rollback and the update back no longer take that module from the key. In v0.3.0 the key lost the module's permissions, though the role and its owner still held them.
- Desktop and iPhone apps: after your session ends on the server, signing in works again. The app forgets the ended session first, so the server no longer refuses the next sign-in with "Sign-in required".
- Delete and other danger buttons in a drawer or sheet look like any other button. Only the button in the confirming dialog is red.
- Expenses: the policy's default currency is picked from the same list of currency codes as an expense, instead of typed as free text. A failed receipt-reading key test says what went wrong in plain words instead of showing a code such as invalid_key.
- Pages you have no access to said it three ways. They all say "You have no access to <page> yet" now and name what to ask an admin for, Expenses included.
- Terminal commands on ERP pages and the Google sign-in lock had no copy button, and the lock's command stood in the page text. They now sit in one fold with a Copy button.
- CRM: companies and deals have an owner again, a person from People. Set it when you add or edit a record, filter the deals board and the companies list by owner, and use owner_id in the API, MCP and CLI. A CRM installed on v0.3.0 gets the owner field within a minute of the update.
- CRM: a company domain or person email that another record already has is shown on that field in plain words, instead of a message from the CRM engine.
- Audit log: CRM, Expenses, Docs and Sign entries name their target instead of showing its id. A deleted target keeps its last known name, such as a deal's.
- Downloads are smaller: the server binary no longer carries source maps, about 20 MB less in each server download.
- The npx installer shows its download progress at each tenth of the archive and at least every 2 seconds.
- On a machine that already runs K3s, `omzero install` says before it starts that it turns off K3s's Traefik and service load balancer and restarts K3s. `omzero uninstall` says a K3s you keep turns them back on at its next restart.
- After the K3s namespace or a bundled service is recreated, the server finds the service's new address at its next start. Deleting the URL from server.toml by hand is no longer needed.
- Setup errors name the step as the setup screens do and point to `omzero setup status --wait` or `journalctl -u omegastar-zero`. The CLI says how to pair again when a reinstalled server's certificate no longer matches its profile.
- CLI: an error about a bad request body, id or option names the value at fault and what to do. API and MCP answers are unchanged.
- CLI: `omzero help <module>` points at `omzero <module> --help`, where a module option left without a value now sends you.
- CLI: `omzero status` and `omzero pair` tell a user who may not read the server's files to use sudo. Without a server, `omzero status` no longer ends in a file-not-found message.

### Known issues

- Roles: after a rollback to v0.2.5 and an update back, members no longer have Drive, Expenses and CRM. v0.2.5's start took them off the Member role. An admin grants them again in Access: a role that holds them, given to the people or groups who need it.
- Apps: plugin pages are new in the iPhone and desktop apps. In the iPhone app, the first time a plugin page opens after the app starts, two of the plugin's shared files download twice, about 67 KB extra. The plugin works, and later opens in the same session download nothing again.
- Drive: on a computer, about half of the first opens of a spreadsheet pause the page once, for about a fifth to a quarter of a second.
- Drive: opening a very large spreadsheet (about 50,000 rows) freezes the page two or three times while it opens, each time for up to about 0.75 seconds. Some opens freeze once more a few seconds after the sheet is ready, for about a quarter of a second.
- Docs: writing a very large page can pause the server while it reclaims memory, for example an import or replacing a whole page. That needs about 2 MB of content or more. The pause lasts up to about a quarter of a second, and nothing is lost.

## v0.3.0

v0.3.0 is the first release after v0.2.5. The server, the `omzero` CLI and the MCP server are rewritten in TypeScript and run on Bun, with the same API, CLI commands, MCP tools and data. v0.2.5 apps, CLIs and MCP clients keep working. It also adds Drive, several assignees per task, NDA and MNDA in Sign, Expenses, a CRM and an audit log for admins. Further additions are an optional Google-only sign-in lock, sidebar groups such as Procurement, Connect an agent, and a web app that fits phones.

Update from Settings > Server > Updates or with `omzero server update apply`. The database and files upgrade in place on the first start; there is no manual step. Drive and CRM arrive not installed: nothing runs until an admin installs them.

### Drive

- Drive: a new module for people's files. Each person has a personal drive, teams have shared drives, and people share files and folders with people, teams and departments. People use it in the app's own Drive section: My drive, Shared with me, Shared drives, Trash, Apps, search and, for admins, Admin.
- Drive: the files live in a bundled file engine, OpenCloud 9.1.2 (Apache-2.0), run unmodified from its official image on K3s. Apache Tika 4.2.0 runs beside it to read the text inside files for search. People never see the engine's own web pages. The app, the API, MCP and the CLI go through the server, which checks permissions. It calls the engine as the person who asked, so the engine records the real owner and author of every change.
- Drive: list and grid views, breadcrumbs, and a quota meter. Create folders, upload by button or drop, rename, move, copy and delete. Uploads go in chunks and continue where they stopped after a reload or a lost connection. Folders download as a zip. Images, PDFs and text preview in the app. Video and audio play in the web app; the desktop and iPhone apps offer them as a download.
- Drive: Word (`.docx`), Excel (`.xlsx` and `.csv`), PowerPoint (`.pptx`) and PDF files open in OMZ's own editors. Word runs on Folio, sheets on xlsx-react-viewer, slides on pptx-react-viewer and PDF on EmbedPDF (view, highlight, ink and notes, saved into the PDF). Each editor uses OMZ's toolbar. In Word files, Comments opens the document's own comments (file comments are in the File menu), Track changes records changes and Show changes shows them. On a phone, slides are picked from a sheet (Slide N of M). New > Document, Spreadsheet or Presentation makes a blank file in the folder you are in.
- Drive: several people edit the same office file at once, live, on the room engine Docs pages use. The room's changes go back into the file as new versions. A save goes through `drive.files_replace` with `If-Match`. It never overwrites a newer save (`412 drive_changed`). Each save is written as the editor whose change it saves, so the file's versions name the real author. Live editing works in the web app and in the desktop and phone apps.
- Drive: when the file changes elsewhere (an upload, sync, a restored version) while someone has unsaved edits, those edits are kept as a copy. The copy belongs to the person whose edits it holds and sits next to the file, or in their own drive when they may not add files there. That person gets a `drive.kept` notification, and the room starts over from the file.
- Drive: sharing with a person, a team or a department as viewer or editor, with an optional end date. The person, or each member of the team or department, gets a notification.
- Drive: public links to a file or folder, with a role (view, edit, or upload for folders), an optional password, expiry and name. A link opens a page of the server at `/drive/s/<token>` without signing in. A link to one file shows and downloads that file. Deleting a link stops it at once. Making links needs the new `drive:share_public` permission.
- Drive: versions. Replacing a file keeps the old content as a version. Version history is open to people with a Can view or Can edit share and to a shared drive's viewers: viewers list and download versions, editors also restore them. It follows live saves without a reload.
- Drive: trash. A delete moves the item to its drive's trash, from where it can be restored, deleted for good, or emptied.
- Drive: shared drives that a team owns together, with viewers, editors and managers. A shared drive keeps at least one manager.
- Drive: search by name and by the text inside files, with snippets.
- Drive: comments on files, with `@` mentions. A person whose drive passes 90 % of its quota gets one notification.
- Drive: files can be mentioned elsewhere too. The `@` menu lists them below the people, and `mentions.search` finds them as kind `file`.
- Drive: the Drive host, `https://drive.<domain>`, is the address for the OpenCloud sync apps. The Apps page shows it and makes app tokens for command-line sync over WebDAV through that host. Sync apps need the server to have a domain.
- Drive: admins install, turn off and on, reconfigure, remove and purge the engine. They set the storage class, volume size, default quota per person, quotas for one person, and a backups folder. `services.backup` and `services.restore` with id `drive` back up and restore the engine's files.
- Drive: when a person is deleted, their files go to a receiver: the admin doing the delete, or the person named in `receiver`. The server moves everything into a folder named after them, shares it with the receiver as editor, and keeps file ids, so shares and links keep working. When Drive cannot hand the files over (it is off, starting or failing), a delete without `receiver` still goes ahead. The files then wait as a pending hand-over that an admin assigns or discards. A delete that names a `receiver` is refused in that case, and nothing is deleted. Each hand-over writes one audit entry, `drive.handover`.
- Drive: agents use every Drive operation as an MCP tool and an `omzero drive` command. Large files go in chunks with `uploads create` and `uploads put`.
- Drive: the server reaches the engine's Graph API through the Apache-2.0 LibreGraph client and its WebDAV through webdav 5.12.0. No AGPL code is compiled into the server.
- Drive: the built-in `member` role gains `drive:read`, `drive:write` and `drive:share_public` on the first start. Each is granted once, so an admin who takes one away later keeps it that way. It is in the permission list (whoami, `/api/me`) as soon as the server starts, not up to a minute later.

### Tasks

- Tasks: a task can have several assignees. The panel's Assignees field takes several people, cards and rows show their faces (three, or two and "+N"), and the assignee filter and My tasks match any of them.
- Tasks: each newly assigned person is notified once. Status changes and comments reach every assignee.
- Tasks: a task from a server before v0.3.0 keeps the single-person picker, so the app still works against an older server.
- Tasks: the engine keeps the first assignee, so its own history, filters and webhooks work as before. Existing assignees become a list of one; nothing is copied or lost.
- Tasks: in the CLI's tables, a task with several assignees lists them comma-joined in its assignee column. A task with one assignee or none prints v0.2.5's row.

### Sign

- Sign: send an NDA or a mutual NDA (MNDA) in one click. Enter the other party's name, email and company. Sign fills in the agreement, makes the PDF, places the signature, name, title, email and date fields for each signer and sends it. It is then tracked like any other document.
- Sign: Waiting for you lists the documents you were sent and have not signed yet, each opening its signing page (`sign.waiting_list`, `GET /api/v1/sign/waiting`, MCP and CLI).
- Sign: admins edit the NDA and MNDA wording in the app, with fill-in fields for the counterparty, effective date, our signer and our company. They get a live PDF preview, reset to starter, delete and create again. Documents already sent keep the wording they went out with.
- Sign: the starters are Common Paper's Mutual NDA (Version 1.0) and One-Way NDA, under CC BY 4.0. PDFs made from them carry the attribution, and a note when the wording was changed. The publisher does not endorse OMZ.
- Sign: Our side in the NDAs tab sets our company (default: the workspace name) and who signs the MNDA for us (default: the person sending).
- Server: new dependency pdfmake 0.3.16 for PDF rendering. NOTICE adds the starters' license and the Roboto font (SIL OFL 1.1).

### Sidebar

- Sidebar: a module with pages of its own, such as Procurement, gets its own group in the sidebar. A group starts closed, opens in place, and remembers per person on each device whether you left it open. While it is closed, it names the page you are on.
- Sidebar: Settings > Sidebar and Default sidebar list groups next to modules, so you can pin, reorder or move a group under More. A group no layout names sits after the pinned pages.
- Sidebar: Expenses, Sign and CRM have icons of their own.
- Sidebar: the pages follow one order on the desktop and in the phone More list. It is Tasks, Chat, Docs, Drive, Meetings, ERP, Expenses, CRM, Sign, People, Connections, Access, Passwords, Proxmox and, for admins, Builder.
- Plugins: a space in `omegastar-plugin.json` may set `"group": true` to be its own sidebar group, or `false` to stay a titled list under More. Without it, service modules' plugins get groups and other plugins keep their look.

### Settings

- Settings: Connect an agent, also in the account menu and the command palette. One click makes an API key for a coding agent and shows a prompt to paste into Claude Code, Codex, Cursor or any other MCP client. The prompt connects the agent over MCP or the omzero CLI. The key is shown once and is revoked in My API keys like any other.
- CLI: `omzero login <server> --api-key <key>` saves a key made in the app in a profile of its own, after checking it, without signing in or making another key. The profile becomes the current one only when no profile is current. `--api-key -` reads the key from standard input, so it stays out of `ps` and the shell history.
- CLI: `omzero logout` deletes the profile's own API key on the server and forgets the profile, even when the key cannot be deleted.
- Settings: Modules lists the modules by their sidebar names and order, with one line on what each does. It shows each engine's state (Not installed, Installing, Ready) beside the switch.
- Settings: a service module's row in Modules shows its id, version and status, and what to do when it failed. Its plugin is read-only under Builder > Plugins.

### Phones

- Phones: the web app fits every phone screen with no sideways scrolling.
- Phones: tab rows put extra tabs behind More, menus open as bottom sheets, tap targets are 44 px, and the keyboard no longer covers what you type.
- Phones: the web app can be installed as a home-screen app (manifest, icons, Apple home-screen tags, an offline page). Its service worker caches nothing, so an installed app never runs an old copy after a server update.
- Phones: a sidebar group opens in place in the More list and never takes a tab. Whether it is open is remembered per person and device, the same as in the desktop sidebar.
- Chat on phones: touch and hold a message for its actions. Return adds a new line, Send sends.
- People: the org chart fits a phone screen.
- iPhone and desktop apps: connect to a server with the Google-only lock on; the connect step treats the locked server as reachable and goes on to Google sign-in.
- iPhone app: says when the server is newer than the app.
- iPhone app: the inbox list shows notifications that arrived while the app was in the background, and after actions taken from the lock screen.
- iPhone app: Passwords closes the keyboard before turning on Face ID unlock.
- iPhone app: when connecting to the server fails, it says why in plain words (wrong fingerprint, untrusted certificate, no answer).
- iPhone and desktop apps: plugin pages, such as Procurement's, load. In v0.2.5 they failed with "Unexpected token '<'".
- iPhone app: the build scripts work with Xcode 27 (DeviceHub) when only the command line tools are selected.
- Android: not part of this release.
- iPhone and Mac apps: a meeting asks for the microphone and camera. The iPhone app closed when a meeting asked for the microphone.
- Meetings on phones: in a call the room fits the screen, so Leave stays in view. The call joins in the app at once, without Jitsi's page that offers its own app.

### Expenses

- Expenses: a new module to track expenses and reimbursements, with no approval flow. It sits under More in the sidebar by default. Drop receipts (PDF, JPEG, PNG, WebP, HEIC) to make one draft per file, or add an expense by hand. Filter by person, category, status and month, with totals per currency.
- Expenses: optional receipt reading with Claude. It is off until an admin sets an Anthropic API key under Expenses > Settings. With it on, each draft opens with the merchant, date, amount and other fields read from the receipt and marked as read. Without it, the form opens empty and the receipt still attaches. The key is stored sealed and never shown, logged or exported, and receipts leave the server only while reading is on. The model defaults to the newest Haiku the key lists, and an API base URL can point at a proxy.
- Expenses: optional policies (currency, receipt required above an amount, categories that are reimbursable or not, with an optional limit). They only label expenses (Over limit, Needs receipt, Not reimbursable) and never block saving.
- Expenses: CSV import with a template and per-row errors, and CSV export of any filter.
- Expenses: everyone adds, edits and deletes their own expenses. Admins (`expenses:admin`) see and edit all, mark expenses reimbursed with an optional reference, and set policies and reading. Members get `expenses:read` and `expenses:write` by default.
- Expenses: every operation is an MCP tool and an `omzero expenses` command.
- Expenses: amounts and dates use the app's shared formats, and a new expense defaults to today's local date.
- Expenses: adding or editing an expense opens a titled panel at the side on wide screens and a full-width titled sheet on phones.
- Expenses: receipts and CSV files are picked with the app's own buttons, not the browser's file control. On phones, amounts in expense cards are left-aligned. The form checks a receipt's size before it uploads.
- Expenses: data stays in the server's PostgreSQL; nothing new is deployed. Receipts up to 20 MiB, CSV imports up to 5,000 rows, exports up to 20,000 rows.
- Expenses: each tab has an address of its own, so a link or a reload opens the same tab.
- Expenses: the list shows each person's name from the server, an expense without a category reads No category, and the policy currency is a select. Deleting a category asks first. On phones the filters stay folded until Filters is pressed.

### CRM

- CRM: a new module for companies, the people at them, deals on a stage board from New to Customer, and notes on any of them. The engine is Twenty, an open-source CRM that runs inside the cluster from its unmodified image. Nobody signs in to it directly: people and agents use OMZ's own CRM section, the API, MCP and `omzero crm`. The update adds CRM on but not installed, so nothing starts, no image is pulled and nothing restarts until an admin runs `omzero crm admin install`. Once installed it runs one more pod and needs about 2.5 GB more RAM; `omzero crm admin remove` takes the pod away and keeps the records. See [CRM](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/modules/crm.md).
- CRM: people and deals can be listed by company and person. A change to the CRM's settings replaces its pod with no break in service: the new pod starts before the old one stops.
- CRM: each tab has an address of its own, and a deal moved to another stage can be moved back with Undo.
- CRM: admins see the engine's state in the Admin tab, and remove or purge it there. `omzero crm admin purge --data '{"confirm": "crm"}'` deletes the CRM and its records for good.
- CRM: one install, remove or purge runs at a time, also across processes. Another remove or purge meanwhile answers `409 crm_busy`. A failed install tries again after 1, 2 and 5 minutes, then every 10 minutes.
- CRM: records show before the CRM's status comes back, and the deal board fills page by page.
- CRM: the company and contact pickers search the server instead of loading every record. Deleting a note asks first.
- CRM: amounts and dates use the shared formats, an empty close date reads Not set, and lists show grey rows while they load.

### Sign-in

- Google-only sign-in (optional, off by default). An admin who has set up Google sign-in can make it the only way in. With it on, a visitor sees Google's sign-in page before anything of the server or its services. Only Google Workspace accounts of the listed email domains get in, with an address Google has verified.
- Sign-in: with the Google-only lock on, API keys, the CLI, MCP, connected agents and the desktop and phone apps keep working. People who already have an account and sign in with Google for the first time keep the same account. Public share links, NDA signing pages and guest links stop working while it is on. The lock needs a server domain. `sudo omzero server google-lock-off` turns it off on the server. Run again once the lock is off, it says so and records nothing new.
- Sign-in: with the lock on, who gets in is decided on Google's own ID token for the sign-in: its email, `email_verified` and `hd` claims. The account's email in Keycloak does not count. When the server cannot read that token, the sign-in stops with 503 and a Sign in again link. The account and its Google link stay.
- Sign-in: update the desktop and iPhone apps to v0.3.0 before you turn the Google-only lock on. An older app that is signed out cannot sign in to a locked server: it shows Cannot reach the server. Apps that are already signed in keep working.
- Sign-in: with the lock on, a refused account sees the server's own refusal page. That is an account in another domain, with an unverified email or outside the domain's Google Workspace. The refused sign-in leaves no new account and no Google link on an existing one, and Google shows its account picker at every sign-in. Chat is used in the app. Zulip's own mobile and desktop apps cannot sign in while the lock is on.
- Sign-in: a browser that sends the same sign-in callback twice goes back to the app instead of showing a page of JSON.
- Sign-in: with the lock on, signing out signs out: the next sign-in goes to Google's account picker, not straight back in.

### Audit log

- Installing, updating, turning on or off and removing a module are now in the audit log, as `modules.install`, `modules.update`, `modules.enable`, `modules.disable`, `modules.remove` and `modules.purge`. Each entry names who acted, the module and its version, and whether the change worked. This covers service modules and built-in modules. v0.2.5 recorded none of these changes.
- Audit log: admins read the server's audit log in Settings > Audit log, filtered by module, action, person and dates, newest first, with every field of an entry. The same list is `audit.list` (`GET /api/v1/audit`), the MCP tool `audit_list` and `omzero audit list`. It needs the new `audit:read` permission, which admins hold.
- Audit log: entries read as words. Who names the person, also behind an API key, and Target shortens ids to 8 characters. The entry's sheet and the filters keep the codes.

### Backend in TypeScript

- Server: the server, the `omzero` CLI and the MCP server are rewritten in TypeScript and run on Bun. The API, the database, the files under `/etc/omegastar-zero` and `/var/lib/omegastar-zero` and the update path stay the same. Releases keep v0.2.5's assets and add the service SDK, `omegastar-zero-service-sdk.tgz`.
- Agents: routes, status codes, error codes, the OpenAPI document and the MCP tools are the same as in v0.2.5, apart from the cases listed under Other differences. v0.2.5 desktop apps, CLIs and MCP clients work with a v0.3.0 server. The v0.3.0 CLI builds its module commands from the server's own API description, as v0.2.5's did.
- CLI: commands, options, exit codes and JSON output are the same. Help and error texts changed, as listed under Messages.

### For module authors

- Modules: server modules are written in TypeScript, in `server/src/modules/<id>/`, and `create-module --kind server` scaffolds one. [Server modules](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/docs/build/server.md) replaces the Rust guide. The `rust` kind and the Rust module template are gone, while service modules, plugins and config APIs work as before.
- Modules: when two modules register the same route pattern, the module registered first serves it. v0.2.5 refused to start.
- Modules: `create-module --kind service` scaffolds a service module from the hello-service example. The server and plugin kinds come with tests, and a service module's `bun run set-version` raises the version in every file that names it. `scripts/dev-release.sh` builds a release of a checkout to try a module in a server.
- Modules: a changed or half-applied migration's error names its module and file after the database library's message.
- Modules: a module can add a page search to `mentions.search` next to Docs', and the `@` menu shows the mention kinds modules register. `docs/build/collab.md` describes notifications, mentions and a service chat account.
- Plugins: an upload whose federation name another plugin uses is stored as before, and its answer warns and names that plugin. The two replace each other in a window, so give one another `remote.name`.

### Restarts and updates

- Server: restarts and updates keep the listening sockets open, so clients get no refused connections during an update. New connections wait and the new server answers them. A server run as a root service from a versioned release writes the systemd drop-in `/etc/systemd/system/omegastar-zero.service.d/50-listen-store.conf` for this. A rollback to v0.2.5 binds its port as before. The update from v0.2.5 keeps them too: while v0.2.5 checks the new build, the new release takes its sockets over, so v0.2.5 accepts no new connection it could cut. While a browser holds an event stream open, v0.2.5 needs up to 10 seconds to stop, and new connections wait that long.
- Server: a start takes requests before it builds the API description and the MCP tool list. `/healthz` calls that arrive together share one round of service checks.
- Server: under heavy load, answers after a start are slower for a while. In our test, at about 400 requests a second, they were slower for 10 to 30 seconds while the server worked off the queued requests. None failed.
- Server: a start keeps the last known public IP when its lookup is slow or fails, and waits at most 1.5 seconds for it. A failed lookup no longer moves the server's address to an interface address.
- Server: a stop or restart is quick, also with Docs pages open. Event streams end at once, requests in flight on any port get up to 10 seconds to finish, and every open WebSocket gets a close frame. v0.2.5 waited the full 10 seconds while an event stream was open and dropped other WebSockets without a close frame.
- Server: a stop or update with the Chat page open takes under a second instead of 10 seconds (v0.2.5 waited 10 seconds). The stop answers the chat event long poll at once, and the app asks again.
- Updates: an update whose unit died before it recorded the outcome no longer stays stuck. The server ends the job at its next start or within two minutes, so `apply` works again. v0.2.5 kept answering 409. For a stuck v0.2.5 update, see Updates in the admin guide.

### Messages

- CLI: help screens have a new layout. `Usage:` comes first, then `[options]` and `[command]` instead of `[OPTIONS]` and `<COMMAND>`.
- CLI: defaults in help read `(default: …)` and `(env: …)` instead of `[default: …]` and `[env: …]`. On a terminal, long lines wrap at the terminal's width.
- CLI: an argument error is one `error: …` line, without the usage line and "For more information, try '--help'." A near miss gets `(Did you mean …?)` instead of the `tip:` lines. Exit codes and output streams are unchanged.
- CLI: help and errors are no longer colored, so `NO_COLOR`, `CLICOLOR` and `CLICOLOR_FORCE` no longer change the output.
- Errors: system errors read as the runtime words them. For example, `ENOENT: no such file or directory, open '…'` replaces `No such file or directory (os error 2)`, and `connect ECONNREFUSED 127.0.0.1:1` replaces the old "error sending request" chain. Some error details now read as the parsing library words them: malformed JSON bodies, TOML files, database URLs, base64 values, certificates and archives. Multipart upload errors keep v0.2.5's text. Status codes and error codes are unchanged.
- Errors: a 422 body error no longer ends in ` at line L column C`.
- Errors: 422 validation messages for an unknown field, an unknown value or a missing field read as the validation library words them. Status, error codes and `error.fields` keys are unchanged.
- Server: log lines are formatted a little differently, and their error details use the new texts. Scripts that match log text may need a change.
- CLI: `omzero setup status --wait` prints the steps again (or the JSON state with `--json`) on a change that matters. That is a step's status, the input setup needs, or a step's progress in tens of percent. A detail that changes on its own, such as the seconds of a running image download, no longer prints them again. v0.2.5 printed on every change of the text.
- CLI: `--profile` and `--url` are refused with a hint at `OMZ_PROFILE` and `OMZ_URL`. Errors from the system, such as a missing file or a refused connection, read as plain words. A command that needs a request body and has none names `--data`.
- CLI: `omzero --help` ends with a paragraph on where module commands come from. Every built-in option and argument has a description.
- CLI: `omzero <module> <command> --help` explains the command from the API description. It shows the method and path, each parameter and option, the body's fields and an example `--data`.
- CLI: module help reads the cached API description. When the server does not answer or refuses the key, a cached copy of any age is used, with one line on standard error. With nothing cached, help fails as in v0.2.5 and adds a hint line.
- CLI: an unknown first word lists the server's modules and points at `omzero --help`.
- CLI: a generated delete says it worked on standard error when that is a terminal. Standard output stays empty, as in v0.2.5.
- CLI: `omzero login` says on standard error when it makes another profile the current one, and how to switch back. A key the server refuses after signing in says which step failed.
- CLI: `omzero server update status` adds a note on standard error when the running version is not the one the last update installed, as after a rollback by hand. Its status lines are unchanged.
- CLI: update hints name the release's installer with `npx -y`, as the install guide does, instead of a package name npm does not have.
- CLI: a connection call that the upstream refuses with 401 or 403 hints that the stored secret may be stale, naming `omzero connections secret set <slug>`.
- Connections: the hint of a call refused for want of a grant names the grant to ask for. A write on a read grant says it needs a write grant. Status, code and message stay v0.2.5's.
- Builder: creating a config API over an archived slug still answers 409 `api_exists`. Its message says the API is archived, and the hint names how to restore or purge it.

### Install and setup

- Install: `omzero uninstall` lists what the server installed, and `omzero uninstall --yes` removes it. That is its systemd units, its K3s namespace, volumes and images, its files, the K3s drop-in and the installer's cache. In the database it is the server's schemas, the modules' schemas, the engine databases and their roles. `--keep-database` leaves the database alone and `--k3s` also removes K3s. The database itself and its owner role stay. v0.2.5 had only a list of commands in the docs.
- Install: a step of `omzero uninstall --yes` that fails is reported and the others still run. When K3s is installed but does not answer, it removes nothing and exits 1.
- Setup: the database step refuses a database that already finished setup (`400 database_in_use` on `url`). See "Reinstall or move a server" in the install guide. v0.2.5 took it and switched the new server to that database partway through setup.
- Setup: the database step refuses `localhost` and loopback addresses (`400 database_on_loopback` on `url`). The bundled services run in K3s pods, where such an address is the pod itself. v0.2.5 took it, and Keycloak failed 15 minutes later.
- Setup: the database step says when the role lacks `CREATEROLE` or `CREATEDB`, with the `ALTER ROLE` command to run.
- Setup: a database, sign-in or admin step whose request was interrupted (a closed tab, Ctrl-C) still runs to its end and records the result. v0.2.5 left the step running until the server restarted.
- Setup: a reinstall replaces a bundled service left from an earlier install with other settings, such as older passwords. v0.2.5 kept the old one.
- Setup: each bundled service starts as soon as its own images are on the node, and images download three at a time. So Keycloak no longer waits for the Zulip image. The images step's detail names each running download with its seconds so far, such as `pulling keycloak 42s, docker-zulip 42s`, instead of the image it was on.
- Setup: the admin step can be tried again with the same email after it failed partway; the person it made is reused. v0.2.5 answered `409 email_taken`.
- Setup: a server whose database is gone starts the services' steps over, also when an earlier `setup.json` says they were done.
- Setup: `omzero setup retry <step>` runs a failed setup step again, locally as root or through the profile. `omzero install` run again on a server in setup retries every failed step that needs no input.
- Setup: a service step's detail says what its rollout waits for, such as a pod still being created.
- Setup: the pairing code is no longer written to the log, since it holds the setup token. The log says where setup waits and that `sudo omzero pair` prints the code.
- Setup: the domain check looks up the domain and every service name at once, so a slow resolver costs one wait instead of one per name.
- Services: a request through a service host gets its 300 seconds to an answer from when its body has been sent. A large upload over a slow link is no longer cut with 502 while it still sends. A body that stops moving for 300 seconds is cut. There is no size limit, as in v0.2.5. The module service proxy and the Vaultwarden proxy keep v0.2.5's limit from the start of the request.
- Services: a bundled service or engine whose pod cannot start fails with the reason and its last log lines. Such a pod has an image that cannot be pulled, a crash loop, a bad configuration or no room on the node. A crash loop fails within seconds and the others in about 90 seconds; v0.2.5 waited 15 minutes. Admins get a notice when the check at start gives up.
- Services: the images of a service are pulled before it is replaced, so the download no longer adds to the outage. A failed pull leaves the running service as it was. A failed pull on the node is an error; v0.2.5 went on as if it had worked.
- Services: a K3s Service or redirect of the server's that was deleted by hand comes back within 5 minutes.
- Services: at start each bundled service is checked on its own, and Keycloak first, so the roles of new modules no longer wait for Chat.
- Services: after a change to its settings, Tasks and Drive answer only when the new pod runs. Before, the change answered while the old pod still served, and the service was then down for about 20 seconds. Sign and the CRM keep answering on the old pod until the new one is ready.

### Other differences

- API: a request path with `.` or `..` segments (also written `%2E%2E`) is resolved before routing, as browsers do. So `/modules/hello/../people/x` now reaches People instead of the hello service, and paths where v0.2.5 answered 400 (`invalid_chat_path`, `invalid_path`) usually answer 404.
- API: request headers reach modules and services sorted by name, and a header sent more than once arrives as one comma-joined value. Where v0.2.5 used the first copy, the joined value counts now. A request with two `Authorization` headers is not signed in (401), and a webhook that sends its `x-kaneo-signature` header twice fails the check.
- API: a lowercase or unknown request method (such as `get`) is refused before it reaches a module: the connection closes without an answer. The body of a GET request is dropped. The chat and sign-in proxies of v0.2.5 forwarded both.
- Server: a HEAD request for a path with a NUL byte (`/a%00b`) is answered like the GET, with the web app. v0.2.5 answered 500.
- MCP: `/mcp` refuses a `Host` header that is not a valid host and port, such as `256.1.1.1` or `h:70000`, with 400.
- Meetings: a meeting token whose header is not base64url, not JSON or not a JSON object is refused, and so is a signing key of length zero.
- Sign-in: an identity token whose payload is a JSON array, or holds a string that is not valid UTF-8, is refused.
- Docs: link previews refuse an answer with both `Transfer-Encoding` and `Content-Length`, a malformed chunk size, or a 101 the server did not ask for.
- Docs: link previews and embeds refuse an IPv6 address with zone id 0 (such as `%0`). They also refuse a host label the URL standard refuses (such as `xn--a`) and a port above 65535. An embed link whose path the URL standard rewrites, such as `/document/../spreadsheets/d`, is not embedded.
- Passwords: an `Authorization` header with two spaces after `Bearer` is not passed on to Vaultwarden.
- Server: outbound requests (setup, update checks, ACME) carry a `connection` header, and their header order and case follow Node's HTTP client. Keycloak admin paths encode `:` as `%3A`.
- Builder: a plugin zip whose compressed data points back before its own start is refused with 400, where v0.2.5 read zeros.
- API: a JSON body nested deeper than 127 levels inside an ignored field answers 400 before other fields are checked. For `{"x":[[...200 deep...]],"name":1}` v0.2.5 answered 422 invalid_body for the type error on `name`.
- Uploads: over HTTP/2, a multipart `boundary=b ` with a trailing blank is accepted. v0.2.5 answered 400 there. Over HTTP/1.1 both accept it.
- Server: the TOML time `07:32:60` reads as `07:32:59`, and more than 9 fraction digits are refused. v0.2.5 read the time as given and truncated the digits. An 81-part dotted key is accepted. The writer writes a bare datetime document and an i128. v0.2.5 refused the key and the document and wrapped the i128.
- Server: the plain-HTTP listeners (the internal port and service hosts) speak HTTP/1.1 only. v0.2.5 also answered HTTP/2 with prior knowledge (h2c). HTTPS still offers HTTP/2.
- CLI and server: outbound HTTPS checks certificates against the system's root certificates, plus the file `SSL_CERT_FILE` names and `NODE_EXTRA_CA_CERTS`, instead of the operating system's own verifier. A private CA that only that verifier trusted, for example through the macOS keychain, may need `NODE_EXTRA_CA_CERTS`. Pinned connections (profiles with a certificate fingerprint) are unaffected.
- CLI and server: outbound requests take a proxy only from the environment: `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` and `NO_PROXY`, in upper or lower case. macOS and Windows system proxy settings are not read, and SOCKS proxies are refused.
- Text: where names, titles, emails, labels, search terms and CLI input are trimmed, U+FEFF (byte order mark) is now trimmed and U+0085 (next line) is not. For example, a connection named only U+FEFF is refused with `invalid_name`, and an email that holds U+FEFF is refused. Setup also lowercases non-ASCII letters in domains and emails now.
- Text: the same trim rule applies to Docs `if_match` values, pairing codes, Apple push key files, notification text and initials. An `if_match` padded with U+0085 no longer matches (412). A padded pairing code can get the other error code, `pairing_prefix` or `pairing_json`.
- Server: the database's TLS files (`sslrootcert`, `sslcert`, `sslkey`) are read when the server starts, so a changed file takes effect at the next restart. With a client certificate and `sslmode=prefer` (or no `sslmode`) over TCP, the connection requires TLS; v0.2.5 went on without TLS against a server that offers none.
- Server: `.pgpass` is read a little differently. Lines shorter than 11 characters and lines with an empty database field are skipped. Ports match as numbers (`05432` matches 5432), and a backslash before an ordinary character is kept.
- CLI: help or a usage error written into a closed pipe (`omzero --help | head`) ends quietly with the command's own exit code. A server answer written into a closed pipe ends with `error: broken pipe` and exit 1. v0.2.5 crashed with exit 101.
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
- Docs: misnested or invalid pasted HTML is read by the HTML5 rules, as browsers read it. Well-formed HTML reads as before. So `<template/>` opens a template, and the content inside it is dropped.
- Docs: link previews decode every HTML entity in a page's title and description, such as `&rsquo;`. A cached preview read at exactly its expiry time is still served from the cache.
- Server: over HTTP/2, a header value that starts or ends with a space, such as `Authorization: Bearer ` with an empty token, is answered as in v0.2.5. For this the server reads HTTP/2 itself. That costs about 6% of HTTP/2 throughput on one connection, and a large upload on a single HTTP/2 stream can run at about half speed on a local network.

### Fixes

- Mentions: `mentions.search` with pages in it (no `kinds`, or `kinds=doc`) answers. In v0.2.5 it failed with `500 database_error` on every call, because it read Docs columns that v0.2.5's own Docs upgrade had renamed. It lists only the pages the caller may open, by the same check as opening a page.
- Sign: uploading a signing certificate, changing the SMTP server or a new engine image no longer takes Sign away. The new engine starts beside the old one, which stops only once the new one answers. v0.2.5 stopped the engine first, so Sign was down for 10 to 47 seconds.
- Proxmox: the enroll command works on a server with a domain whose certificate nodes do not trust (a private ACME authority or an uploaded certificate). The command and its script now pin the server's key unless the public ACME authority issued the certificate. A script fetched from another address posts back to that address. v0.2.5 never pinned a domain, so `curl` on the node refused it.
- Proxmox: running the enroll command again can no longer break a host that is already enrolled. The script now checks first that it reaches the server with its pin, and when it does not, it stops with nothing changed on the node. Each run makes a new token, `omz@pve!omz-<random hex>`. Older tokens go only after the server has taken it; a refused run deletes what it made. `--remove` deletes every token the script made. In v0.2.5 a run whose post-back failed had already replaced the token the server held, so the host stopped reporting.
- Proxmox: the enroll command fetches the whole script before bash runs it. When the node cannot fetch it (no answer, a wrong pin), the line stops with curl's error and a non-zero exit, and nothing runs. In v0.2.5 the command piped curl into `bash -s`, so a failed fetch exited 0.
- Tasks: a person who was deleted and invited again with the same email opens Tasks again; the task engine's user moves to the new person. Before, Tasks answered "a record with this key already exists".
- API keys: a key made on v0.3.0 without scopes of its own (Connect agent, `omzero login`) holds what its owner holds at each use. A module installed later (CRM, Drive, Expenses, a config API) therefore reaches it. A key made with chosen scopes keeps them, and an owner who loses a permission takes it from every key. v0.2.5 fixed a key's permissions when it was made. Keys made before the update keep what they had; make a new key to reach modules added later.
- Modules: config-API permissions such as `x.tasks:read` can be granted to roles and people. Archiving a config API keeps them and every grant, so a restore gives people the access they had; a purge removes them. v0.2.5 answered 400 `unknown_permission`.
- Plugins: an updated plugin shows its new version on the next page open, with no reload or relaunch of the app. Before, a window or the phone app kept the old version until it was reloaded or relaunched.
- Services: service modules installed on v0.3.0 can ask for a connection and call it, as the docs say; v0.2.5 answered 403. A module's token keeps the scopes it was made with: a module installed before the update keeps its token and the access it had, through any update.
- Modules: a restart keeps a service module's default grants (v0.2.5 dropped them at each restart). A module's role defaults are given once, at its first install. A start or a module update (by hand or when the server moves an add-on to its catalog version) gives none. A grant an admin took away stays away, and one v0.2.5 had dropped before the update stays dropped. A permission a later module version adds is granted by an admin in Access.
- Modules: a service module gets every people and group event made after its install or update. v0.2.5 could lose the events of the first seconds after an install.
- Modules: service modules get people and group events in commit order. A change that commits after a newer one is no longer skipped, which v0.2.5 also did. While an older write transaction is open in the server's database, newer events wait for it, and after a minute the server logs a warning naming that transaction.
- Modules: a service module gets each people and group event once across an update, a rollback to v0.2.5 and the update back to v0.3.0.
- Modules: module pages join and leave the sidebar when a module is turned on or off, without a reload. A plugin page turned on since the window loaded opens without a reload too.
- Service modules: an update or a secret change made while a module is off takes effect when it is turned on.
- Service modules: an install or update the server did not finish shows as failed once the server starts again, with what to run. Turning off a failed or installing module stops its process. An update or enable on K3s waits for the new pod before its health check.
- Service modules: an update whose manifest has no `ui` or no `api.openapi` takes the page or the operations away.
- Service modules: a purge deletes a binary module's state directory. It drops the module's schema and role also after an update turned its database off.
- Service modules: a binary named by a path on the server must be a regular file, not a link, that everyone may read and run. Anything else is refused with the field error `invalid_binary`.
- Builder: removing a plugin and archiving a config API ask first and say what stops. A plugin's drawer uploads a new version, and upload warnings show.
- Builder: archiving a config API keeps its `x.<slug>:*` roles and their grants. Only a purge removes them.
- Builder: a plugin bundle whose entries start with `./`, as `tar -C dist -czf x.tgz .` writes, is accepted. So is a zip made in the Finder, whose `__MACOSX/` and `.DS_Store` entries are left out.
- App: plugin spaces and pages appear one round trip sooner, and pull to refresh on a phone reads them again.
- Plugins: plugin files carry an ETag and answer 304 when unchanged, hashed chunks may be cached for good, and files go gzip-compressed when the browser accepts it. A file the current version lacks comes from the newest other stored version, so a tab still running the version before keeps loading after an update.
- Modules: Procurement's pages fit a phone screen. As the server starts, an add-on that is turned on is updated to `ghcr.io/couplet-physical-ai/omz-procure:0.2.5` (digest `sha256:8ade2870cd17f84e92a1b6083389bc196a8fe896641ef93386ae4e4bed69848a`, built from openprocure `86ade856`). This is the update `omzero modules update procure` makes.
- Settings: Server lists each service address with its real state (getting a certificate, active, needs attention, or on its own port). It used to say "unknown".
- Roles: `drive:share_public` and `erp:approve` show in the roles page with their descriptions, so a custom role can grant them.
- Roles: saving a role that held one of them no longer drops it.
- Chat: a service module removed with its data and installed again gets its chat account back, and a person invited again gets a new account. v0.2.5 failed with "Email is already in use".
- Chat: on phones, a channel opened from the list shows all its messages and scrolls. Long channel names end in an ellipsis.
- Chat: with a topic open on a narrow window or a small laptop screen, the topic panel lies over the conversation instead of squeezing it. The composer tools wrap, and search says "1 result".
- Chat: a channel's name shows in full in its header; the description gives way first.
- Chat: the Edit action no longer shows on a message that Zulip will not let you edit any more (the server's edit time limit, 10 minutes by default). Clicking Edit just as the limit passes says so instead of opening the editor.
- Chat: a new installation names Zulip's update channel "announcements" instead of "Zulip". Existing servers keep their channels.
- Chat: a channel you just created shows you as its member instead of "0 members" until a reload.
- Chat: the chat session and its Zulip event queue outlive the Chat page, so Chat opens again without a new registration. The queue is deleted 5 minutes after you leave, and at once on sign-out.
- Chat: the chat session also ends when the app's session expires or the Google-only lock ends it.
- Meetings: a call keeps running when you leave Meetings. Other pages show an In a call row with Back to call and Leave. The call ends on sign-out or when meetings are turned off.
- Mentions: searching for pages works. v0.2.5 answered 500.
- Passwords: several server starts within a few minutes no longer make the password vault unavailable. The Vaultwarden admin session is kept across starts.
- Passwords: after you delete an item, the next item no longer opens with the delete question, a revealed password or the move form still showing.
- Passwords: the vault proxy refuses every spelling of the Vaultwarden admin path, such as `/vault/%61dmin`. v0.2.5 let encoded spellings through.
- Passwords: on a phone, an item without a website or username shows no empty label.
- People: after you save your profile, leaving the page within half a second no longer sends you back to your profile.
- People: "Remove photo" shows only for people who have a photo, and removing your own photo says your initials take its place.
- People: a profile's direct reports no longer show 0 for a moment while they load, or when they load before the person. A long name in a phone's profile header no longer runs under "Back to directory". Deleting a team or department asks in the app's own dialog.
- Docs: in the share dialog, a person or group picked after choosing a level such as "Can edit" is added at that level. It used to go back to "Can view" on every pick.
- Docs: the share dialog's access levels show in full, such as "Can comment". On phones, a share row shows the person's full name on its own line, with the access level and the remove button under it.
- Docs: the search's "Updated any time" select is as wide as its longest option on phones.
- Docs: leaving Docs gives the browser tab its previous title back.
- Docs: the page Info panel opens, also for a page that has no labels, and shows the page's labels (GET page now returns `labels`). It crashed in v0.2.5.
- Docs: the home page's "Edited by you" list shows the pages you edited. It stayed empty in v0.2.5.
- Sign: file names with `"` or non-ASCII characters reach the signing engine whole. v0.2.5 refused names with `"` and kept only the ASCII fallback of a name sent as `filename*`.
- Tasks: the board's assignee filter is labeled "Filter by assignee".
- Tasks: the board fits four columns on a 1280-wide screen; more columns wrap onto the next row.
- Tasks: in an empty project, Add a task adds the typed title.
- Notifications: task assignment and status notices no longer show the task title twice in the inbox.
- Notifications: the web settings page no longer points to a push switch that only the iPhone app has.
- Connections: the link in a connection-request notification lists that request first and marks it. Request, grant and call-log rows and the withdraw dialog name the connection instead of its slug.
- Connections: the call examples use this server's address and a real connection's slug. The curl example keeps its lines whole.
- ERP: Install ERP opens a titled dialog for the company name. The CLI command and MCP tool under lists, approvals and reports fold under one line.
- Proxmox: a fresh enrollment code reads 30 min, the live stream says Connecting before its first numbers, and a stopped guest's legend shows a dash. Node alert counts wait for the guest list.
- Meetings: checking the meeting status while meetings are off no longer re-creates an empty `omz-meet` Service in the cluster.
- Uploads: a file name sent as `filename*`, as curl and many clients do, is read. A browser's `%22`, `%0A` and `%0D` in a file name are decoded.
- App: a new page opens at its top in the web, desktop and iPhone apps, instead of at the scroll position of the page before.
- App: deleting a task comment or a saved expense's receipt, deactivating a person and withdrawing an invite ask first in a titled dialog. Your own profile has no Deactivate. Empty lists in Drive, Sign, NDAs and Expenses say what to do, and a filtered Expenses list offers Clear filters.
- App: every module shows one shared page when it is not installed, installing, turned off or not answering, and one when you have no access. Admins get the action, such as Install Drive or Turn Tasks on. Members see who to ask.
- App: a member who opens an admin-only page or an admin tab of Settings gets the no-access page. It says who to ask, and so does a plugin page not shared with them.
- App: signing out removes what the person left in browser storage. Signing out and pairing with a server start the window over, so no one sees the last person's pages.
- App: form fields say Required or Optional beside their label.
- App: Docs, Chat, Meetings, Drive, ERP, CRM, Sign, Connections, Access, Proxmox and Settings use the shared page header, so their titles sit and size alike.
- App: a notice with an action, such as Undo, stays 10 seconds instead of 4.5.
- App: after a server update, a tab with an open dialog reloads only once the dialog closes, so a half-typed form stays on screen.
- Speed: Drive editors open while the file's room syncs, and a folder asks for its listing, drives and hand-overs at once. Large Docs pages load in pieces and keep the server responsive.
- Speed: Sign, Tasks, ERP and Expenses read what a page needs at once instead of one query after another.
- App: Drive, Sign, Tasks, ERP and Connections use one shared date format. Dates leave out the year within the current year, and times ago use the same words.
- Web app: all of a person's tabs share one event stream per kind (notifications, the open module's updates). Several tabs on an HTTP/1.1 connection no longer use up the browser's six connections per server and stall other requests.
- Web app: the server sends the app's versioned files (`/assets/`) compressed when the browser accepts gzip, and lets browsers keep them. A page or an editor opened again loads from the browser's cache. Every other answer is as before.
- Phones: the More list opens as a titled sheet over a dimmed page, Settings stays above the tab bar, and members no longer see Access or Proxmox there.
- Phones: with the keyboard up, a sheet or dialog button works on the first tap (Save in Expenses, Turn on Face ID in Passwords).
- Installer: when the server does not start, the installer stops within seconds and shows the service's state and last log lines. It used to wait 15 minutes and say the service images were downloading.
- Installer: K3s is pinned to v1.37.4+k3s1. A failed download of K3s's script now stops the install with a clear error, and run again on a set-up server the installer leaves a running K3s alone.
- Installer: run again on a set-up server, the installer waits for the server to answer as the new release, like an update. If it does not, the installer shows why and how to roll back, and exits 1. Run on the same release, it says the server already runs it.
- Installer: `omzero install --no-follow` prints the pairing code and the browser link and exits, so cloud-init and provisioning scripts return. Without it the installer follows setup as before.
- People: one person whose Keycloak user was deleted in Keycloak's own admin no longer makes the people list, org chart, direct reports and team members fail for everyone. That person is listed as No sign-in account, with `provisioning_status` `missing`. v0.2.5 had the same fault.
- People: adding a person whose roles, teams or profile could not be saved leaves no Keycloak user behind, so the same email can be added again.
- Roles: removing a permission from the Member or Guest role now stays after a restart; v0.2.5 set it again at every start. Each module's defaults are given once, at its first install. The modules a server had before the update keep what v0.2.5 listed and get nothing at the first v0.3.0 start.
- API keys: a key made on v0.3.0 and scoped to the Member or Guest role holds the permissions that role grants, while its owner holds them. In v0.2.5 such a key held the role's name only, and every module refused it. Keys made before the update still hold nothing; make a new key.
- API keys: a key made without scopes (`omzero login`) no longer fails when Keycloak still holds roles of a module the server no longer runs.
- Access: a role left by a module the server no longer runs, such as `inventory:admin`, shows as Removed module. It can be deleted, or kept for when the module comes back. A service module's permissions show its own name, and the Builder's read Builder. The built-in roles read Admin, Member and Guest.
- Notifications: a role notice names the module and what it allows, such as "access to Tasks API (read and write)", instead of the permission's code.

### API

The API change is additive. Every existing route, field, status code, error code, operation id, MCP tool and CLI command works as before, apart from the cases listed under Other differences. v0.2.5 apps, CLIs and MCP clients keep working. They see the new tools and commands once they fetch the API description again; the CLI does that within an hour, or at once with `--refresh`.

- Tasks: `tasks.assignee_add` (`PUT /api/v1/tasks/items/{task}/assignees/{person}`) and `tasks.assignee_remove` (`DELETE` on the same path), as `omzero tasks assignee-add|assignee-remove`. Tasks carry `assignee_ids` in order, and `assignee_id` is the first. Writes take `assignee_ids`; a write with only `assignee_id` makes that one person the assignee, as before. Giving both with a different first person answers `400 tasks_assignees_mismatch`.
- Sign: `sign.nda_list`, `sign.nda_create`, `sign.nda_get`, `sign.nda_update`, `sign.nda_delete`, `sign.nda_reset`, `sign.nda_preview`, `sign.nda_send`, `sign.nda_settings_get`, `sign.nda_settings_set`, `sign.nda_sent_get` and `sign.waiting_list` (`GET /api/v1/sign/waiting`). Existing Sign operations are unchanged.
- Drive, files and folders: `drive.items_list`, `drive.items_get`, `drive.items_update`, `drive.items_copy`, `drive.items_delete`, `drive.folders_create`, `drive.files_upload`, `drive.files_replace`, `drive.files_content`, `drive.files_download`, `drive.files_link`, `drive.files_text`, `drive.previews_get`, `drive.search`, `drive.quota_get` and `drive.events`.
- Drive, uploads: `drive.uploads_create`, `drive.uploads_get`, `drive.uploads_list`, `drive.uploads_put` and `drive.uploads_cancel`.
- Drive, versions and trash: `drive.versions_list`, `drive.versions_content`, `drive.versions_restore`, `drive.trash_list`, `drive.trash_restore`, `drive.trash_delete` and `drive.trash_empty`.
- Drive, sharing and links: `drive.shared_list`, `drive.shares_list`, `drive.shares_create`, `drive.shares_update`, `drive.shares_delete`, `drive.links_list`, `drive.links_create`, `drive.links_update`, `drive.links_delete`, `drive.public_get`, `drive.public_content` and `drive.public_upload`.
- Drive, shared drives: `drive.drives_list`, `drive.drives_get`, `drive.drives_create`, `drive.drives_update`, `drive.drives_delete`, `drive.members_list`, `drive.members_add`, `drive.members_update` and `drive.members_remove`.
- Drive, comments: `drive.comments_list`, `drive.comments_create`, `drive.comments_update` and `drive.comments_delete`.
- Drive, sync apps: `drive.sync_get`, `drive.app_tokens_list`, `drive.app_tokens_create` and `drive.app_tokens_delete`.
- Drive, hand-overs: `drive.handovers_list`, `drive.handovers_assign` and `drive.handovers_delete`.
- Drive, admin: `drive.admin_status`, `drive.admin_install`, `drive.admin_enable`, `drive.admin_disable`, `drive.admin_reconfigure`, `drive.admin_sync`, `drive.admin_secret_rotate`, `drive.admin_settings_get`, `drive.admin_settings_set`, `drive.admin_quota_get`, `drive.admin_quota_set`, `drive.admin_remove` and `drive.admin_purge`.
- Drive, live editing: `drive.live_base` (`GET /api/v1/drive/items/{id}/live/base`, the file content a room is built on) and `drive.live_save` (`POST /api/v1/drive/items/{id}/live/save`, a new version now). The room socket (`GET /api/v1/drive/items/{id}/live`) is not an operation, as Docs' page sockets are not.
- Drive in all: 75 operations under `/api/v1/drive`, each an MCP tool `drive_*` and an `omzero drive` command.
- People: `people.delete` (`DELETE /api/v1/people/{id}`) takes an optional `receiver` (a person id or email) for the person's Drive files, also as `omzero people delete <person> --receiver <person>`. Only a delete with `receiver` can answer the new errors `400 drive_receiver_invalid`, `409 drive_off`, `409 drive_not_ready` and `502 drive_handover_failed`, and then nothing is deleted.
- Platform: the plugin manifest's `ContributedSpace` gains the optional `group` field, and sidebar layouts accept group ids (a space id such as `procure`). A manifest without it serializes to the same bytes, so plugin digests do not change.
- Docs: `GET /api/v1/docs/pages/{id}` answers the page's `labels` (`DocsPage.labels`).
- Expenses: 22 operations under `/api/v1/expenses`, each an MCP tool `expenses_*` and an `omzero expenses` command. Expenses and receipts: `expenses.list`, `expenses.create`, `expenses.get`, `expenses.update`, `expenses.delete`, `expenses.receipts.add`, `expenses.receipts.download`, `expenses.receipts.delete`, `expenses.receipts.read`, `expenses.receipts.read_stored`, `expenses.reimburse` and `expenses.unreimburse`. Policy, export, import and reading: `expenses.policy.get`, `expenses.policy.set`, `expenses.export`, `expenses.export_csv`, `expenses.import`, `expenses.import_template`, `expenses.reading.get`, `expenses.reading.set`, `expenses.reading.test` and `expenses.reading.models`.
- CRM: 24 operations under `/api/v1/crm`, each an MCP tool `crm_*` and an `omzero crm` command. They are `crm.status`, `crm.admin_install`, `crm.admin_remove` and `crm.admin_purge`, and list, create, get, update and delete for `crm.companies`, `crm.people`, `crm.deals` and `crm.notes`. `crm.admin_purge` (`POST /api/v1/crm/admin/purge`) needs `{"confirm": "crm"}` and otherwise answers `400 crm_confirm`.
- Audit: `audit.list` (`GET /api/v1/audit`), the MCP tool `audit_list` and `omzero audit list`.
- Access: `access.google_lock_get`, `access.google_lock_set` (`GET` and `PUT /api/v1/access/google-lock`) and `access.google_lock_test` (`GET /api/v1/access/google-lock/test`), as `omzero access google lock get|set|test`.
- Access: each listed API key carries `follows_owner`, `cannot_reach` and `current`.
- CLI: human tables and field views keep v0.2.5's columns. Fields added since v0.2.5, such as `assignee_ids`, `labels` and the key fields, show with `--json` and in MCP.

### Upgrade

- No manual step. Update from Settings > Server > Updates or with `omzero server update apply`. The configuration, the data and the pinned certificate stay. Back up first.
- The server restarts once. The switch from v0.2.5 refuses no connection: while v0.2.5 checks the new build, the new release takes over its listening sockets, and new connections wait until the new server answers. In our tests they waited up to about 3 seconds. While a browser holds an event stream open, v0.2.5 takes up to 10 more seconds to stop, and new connections wait that long. If v0.3.0 does not answer within 120 seconds, the server goes back to v0.2.5 by itself.
- Migrations run on the first start: 1001 (Core, `omz.audit_log.xact`), 11001 (Services, `omz.services_modules.events_position`) and 12001 (Tasks, `omz.tasks_assignees`). The others are 17001 (Sign, the NDA and MNDA wording and the copies as sent), 18000 to 18002 (Drive, the `omz.drive_*` tables) and 19000 (Expenses, expenses, receipts and categories).
- The bundled services keep running through the update: their pods are not restarted or changed. As the server starts, a Procurement add-on that is turned on is updated to its 0.2.5 image, as `omzero modules update procure` would update it.
- Members get Drive (`drive:read`, `drive:write`, `drive:share_public`), Expenses (`expenses:read`, `expenses:write`) and CRM (`crm:read`, `crm:write`) on the first start. Expenses receipt reading stays off until an admin sets an Anthropic API key.
- Drive arrives not installed: no engine runs and no image is pulled. Drive operations answer `404 drive_not_installed` until an admin installs it. Give the server a domain first if people will use the sync apps, and pick where the files go: with K3s's default storage they land on the root disk.
- CRM arrives on but not installed: nothing starts, no image is pulled and nothing restarts until an admin runs `omzero crm admin install`. Once installed it runs one more pod and needs about 2.5 GB more RAM. `omzero crm admin remove` takes the pod away and keeps the records.
- The Google-only sign-in lock arrives off. Update the desktop and iPhone apps to v0.3.0 before you turn it on.
- CLI help and error texts and server log lines read differently. Outbound HTTPS checks certificates against the system's root certificates, plus the file `SSL_CERT_FILE` names and `NODE_EXTRA_CA_CERTS`. Status codes, error codes and exit codes stay, apart from the cases listed under Other differences.
- Modules: a server updated from v0.2.5 keeps a service module named `crm`, `drive`, `expenses` or `audit` exactly as before. The built-in module of that name stays out: no pages, permissions, API, MCP tools or start. Removing the service module brings the built-in module in without a restart. The old module's roles and every grant of them go first, so nothing granted for the old module opens anything of the new one.

### Known issues

- API keys made on v0.2.5 keep exactly the permissions they had, as a module added later never reached a key in v0.2.5. So they cannot reach modules added in v0.3.0 (CRM, Drive, Expenses, the audit log). Settings > My API keys marks such a key, and its Reconnect button makes a new key with your current permissions. `omzero --json keys list` and the MCP keys_list tool show the same as `cannot_reach`. Keys made on v0.3.0 by Connect an agent or `omzero login` follow your permissions.
- After a rollback to v0.2.5 and an update back within a few minutes, Passwords and adding people can fail for up to about 5 minutes, then recover by themselves. No data is affected. v0.2.5 had this on every restart.
- If the new release of an update never answers, the update rolls back by itself when its wait runs out. The wait is 2 minutes by default and at least 10 seconds (`OMZ_UPDATE_HEALTH_SECS`). Requests sent during that wait fail, as on v0.2.5. An update whose new release starts normally loses none.
- Under heavy load, answers after a start are slower for a while. In our test, at about 400 requests a second, they were slower for 10 to 30 seconds while the server worked off the queued requests. None failed.
- Docs: turning a very large Markdown document (about 1 MB) into a page can briefly use up to about 400 MB of memory.
- Docs: the first open of a very large document after a restart can pause the server while it reclaims memory. The pause lasts up to about a quarter of a second. It needs about 2 MB of saved edits or more, and nothing is lost.
- Drive: opening a very large spreadsheet (about 50,000 rows) freezes the page two or three times while it opens. Each freeze lasts up to about 0.7 seconds.
- Desktop and iPhone apps: your session can end on the server while the app is open or in the background. You signed out on another device, an admin ended your sessions, or it expired. The app then shows the sign-in screen, but every sign-in fails with "Sign-in required". v0.2.5 does the same. To sign in again: on the sign-in screen tap Use another server, connect to the same server address with its fingerprint, and sign in. The web app is not affected.
- An engine install (Drive, Chat, Sign, CRM) that hits a passing registry error stays failed. Install it again, for Drive with `omzero drive admin install`.
- Over HTTP/2 the server reads the protocol itself. That costs about 6% of throughput on one connection, and a large upload on a single HTTP/2 stream can run at about half speed on a local network.
- Behavior that differs from v0.2.5 is listed under Messages and Other differences. For example, the plain-HTTP listeners speak HTTP/1.1 only, proxies come only from the environment, and a request path with `.` or `..` segments is resolved before routing.
- Android: not part of this release.

### Third-party forks

The web app and the server pin these forks by commit. Each is the upstream release plus the fixes listed, and nothing else.

- pptx-react-viewer 5.18.0: fork `github.com/couplet-physical-ai/ooxml`, branch `omz/pptx-5.18.0`, built package pinned at `e367d772a36925b7e2391be8a2ac63ba8940d8d9` (version 5.18.0-omz.2). Fixes: the follow bar stays hidden with `showToolbar=false`; the active slide is clamped when the deck shrinks; no phantom remote cursor at the origin.
- ooxml-ui 2.21.1 (used by @christophervr/xlsx-react-viewer 2.4.0 and pptx-react-viewer): fork `github.com/couplet-physical-ai/ooxml`, branch `omz/xlsx-ui-2.21.1` from tag `ooxml-ui@2.21.1`, built package pinned at `0b1c3ecb0d3c3e2bf7827f2271edb63a93271379` through the app's `overrides`. Fixes: `<xlsx-editor>` exposes `runCommand`, `commandState` and `addSheet` for a host toolbar. Collaborator name tags fade once a selection settles, so they no longer cover the cell above. Toasts get `part="toast"` for host styling. Only `dist/xlsx.js` and four declaration files differ from the 2.21.1 release.
- @stll/folio-core 0.97.0: fork `github.com/couplet-physical-ai/folio` (of stella/folio), branch `omz/folio-0.47.0` from release commit 81974c122, built package pinned at `eac1c617fbec24a0bacc1af9c9d7026dd966225f` (0.97.0-omz.6) in the app's and the server's dependencies and the app's `overrides`. Fixes: a room's copies stay equal through list edits and their undo. Edits go out as plain JSON, so undoing an inserted table no longer stops the room. Tab and Shift+Tab in a table cell move to the next and previous cell. Tab in the last cell adds a row and puts the caret in its first cell. Table lines stay at least one screen pixel wide at any zoom, so every outer edge shows on a phone. A table clips without scrolling, so its top line stays.
- @stll/folio-react 0.47.0: same fork and branch, built package pinned at `f2dd82958d7ac0a94d71c58226567a8664b986d9` (0.47.0-omz.4). Fixes: a remote peer's name tag sits at its caret; `toggleComments()` and `onCommentsShownChange` let a host toolbar show the comments. The paged editor keeps table rules one device pixel wide under its zoom.
- libre-graph-api-typescript-axios: fork `github.com/couplet-physical-ai/libre-graph-api-typescript-axios`, pinned at `8d2b4da53ebd175e2c36ccfaa63167c90ef19a19`. It adds only a `package.json` and the built files, so the client installs from git. The generated code is upstream's.
- EmbedPDF (@embedpdf/* 2.15.1): no fork. The app starts its worker engine with the self-hosted `pdfium.wasm` and fallback fonts, so no request goes to a CDN.
- OpenCloud 9.1.2 and Apache Tika 4.2.0 run from their official images, unmodified.
- ooxml-core 2.22.0: no fork. A bun patch, `app/patches/ooxml-core@2.22.0.patch`, changes how it reads a sheet's merged ranges. It keeps exactly the same ranges, and no longer compares each range with every range kept before it.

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
