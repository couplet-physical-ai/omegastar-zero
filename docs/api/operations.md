# Operations

Every operation the built-in modules serve, by module. The operation id is also the MCP tool name (with `_` for `.`) and the CLI command (with spaces for `.`). This list was generated from `/api/openapi.json` of version 0.1.0; your server's own `/api/openapi.json` is always the current truth, and it also lists the operations of your config APIs.

Besides these, every server answers `GET /healthz`, `GET /api/modules`, `PATCH /api/modules/{id}`, `GET /api/openapi.json` and `GET /.well-known/jwks.json`, and every config API `<slug>` adds the operations shown in [Config API](../build/config-api.md#the-generated-api).

## Setup

| Operation | Method | Path | Summary |
|-----------|--------|------|---------|
| `setup.admin` | POST | `/api/setup/admin` | Create the first admin, finish setup and get an API key and a session |
| `setup.database` | POST | `/api/setup/database` | Give the PostgreSQL connection string; the server checks it, creates its schemas and migrates |
| `setup.domain` | POST | `/api/setup/domain` | Set the server's domain, which turns on Let's Encrypt certificates, or skip with null |
| `setup.events` | GET | `/api/setup/events` | Stream the setup progress as server-sent events, one per change |
| `setup.retry` | POST | `/api/setup/retry` | Run a failed step again; input steps wait for their input again |
| `setup.sso` | POST | `/api/setup/sso` | Turn on Google sign-in with an OAuth client, or skip with null; Google needs a domain |
| `setup.state` | GET | `/api/setup/state` | Read the setup progress; with the setup token it includes the pairing code |

## Sign-in

| Operation | Method | Path | Summary |
|-----------|--------|------|---------|
| `auth.callback` | GET | `/api/auth/callback` | Finish a browser sign-in (Keycloak redirects here) |
| `auth.google_start` | GET | `/api/auth/google/start` | Start signing in with Google (browser redirect) |
| `auth.login` | POST | `/api/auth/login` | Sign in with email and password |
| `auth.logout` | POST | `/api/auth/logout` | End the current session |
| `auth.me` | GET | `/api/me` | The signed-in user with roles and permissions |
| `auth.providers` | GET | `/api/auth/providers` | Which sign-in methods are available |

## API keys

| Operation | Method | Path | Summary |
|-----------|--------|------|---------|
| `keys.create` | POST | `/api/keys` | Create a personal API key |
| `keys.delete` | DELETE | `/api/keys/{id}` | Revoke an API key |
| `keys.list` | GET | `/api/keys` | List your API keys |

## Access

| Operation | Method | Path | Summary |
|-----------|--------|------|---------|
| `access.group_member_add` | PUT | `/api/v1/access/groups/{id}/members/{user_id}` | Add a user to a group |
| `access.group_member_remove` | DELETE | `/api/v1/access/groups/{id}/members/{user_id}` | Remove a user from a group |
| `access.group_members` | GET | `/api/v1/access/groups/{id}/members` | List the direct members of a group |
| `access.group_roles_get` | GET | `/api/v1/access/groups/{id}/roles` | Roles a group grants its members, with their permissions |
| `access.group_roles_set` | PUT | `/api/v1/access/groups/{id}/roles` | Replace the roles a group grants its members |
| `access.groups_create` | POST | `/api/v1/access/groups` | Create a group, at the top or under a parent |
| `access.groups_delete` | DELETE | `/api/v1/access/groups/{id}` | Delete a group and its subgroups |
| `access.groups_list` | GET | `/api/v1/access/groups` | List groups (teams and departments) by path |
| `access.permissions` | GET | `/api/v1/access/permissions` | List every module permission |
| `access.role_update` | PUT | `/api/v1/access/roles/{name}` | Change the permissions and description of a custom role |
| `access.roles_create` | POST | `/api/v1/access/roles` | Create a custom role from permissions |
| `access.roles_delete` | DELETE | `/api/v1/access/roles/{name}` | Delete a custom role |
| `access.roles_list` | GET | `/api/v1/access/roles` | List roles with the permissions they grant |
| `access.user_roles` | GET | `/api/v1/access/users/{id}/roles` | A user's roles and effective permissions |
| `access.user_roles_set` | PUT | `/api/v1/access/users/{id}/roles` | Replace a user's roles |
| `access.users` | GET | `/api/v1/access/users` | List users for pickers |

## People

| Operation | Method | Path | Summary |
|-----------|--------|------|---------|
| `people.create` | POST | `/api/v1/people` | Create an identity account and directory profile |
| `people.deactivate` | POST | `/api/v1/people/{id}/deactivate` | Deactivate a person and bundled service accounts |
| `people.delete` | DELETE | `/api/v1/people/{id}` | Delete a person, their account and their bundled service accounts |
| `people.departments_create` | POST | `/api/v1/people/departments` | Create a department identity group and metadata row |
| `people.departments_delete` | DELETE | `/api/v1/people/departments/{id}` | Delete a department group and metadata row |
| `people.departments_list` | GET | `/api/v1/people/departments` | List departments from identity groups |
| `people.departments_update` | PATCH | `/api/v1/people/departments/{id}` | Update department description and lead |
| `people.direct_reports` | GET | `/api/v1/people/{id}/reports` | List a person's direct reports |
| `people.email_add` | POST | `/api/v1/people/{id}/emails` | Add a secondary email that also signs in |
| `people.email_primary` | POST | `/api/v1/people/{id}/emails/{email}/primary` | Make a secondary email the primary one |
| `people.email_remove` | DELETE | `/api/v1/people/{id}/emails/{email}` | Remove a secondary email |
| `people.emails` | GET | `/api/v1/people/{id}/emails` | List a person's emails, the primary one first |
| `people.get` | GET | `/api/v1/people/{id}` | Get a person by identity id |
| `people.invite` | POST | `/api/v1/people/{id}/invite` | Make a new invite link for a person who has not joined |
| `people.invite_accept` | POST | `/api/v1/people/invites/accept` | Sign in with an invite link and choose a password (no sign-in needed) |
| `people.invite_open` | POST | `/api/v1/people/invites/open` | Read an invite link (no sign-in needed) |
| `people.invite_revoke` | DELETE | `/api/v1/people/{id}/invite` | Withdraw a person's waiting invite link |
| `people.list` | GET | `/api/v1/people` | List people with search, filters, and keyset paging |
| `people.org_chart` | GET | `/api/v1/people/org-chart` | Get the active people tree from manager links |
| `people.photo_delete` | DELETE | `/api/v1/people/{id}/photo` | Remove a person's photo so initials show again |
| `people.photo_get` | GET | `/api/v1/people/{id}/photo` | Get a stored photo or generated initials |
| `people.photo_upload` | POST | `/api/v1/people/{id}/photo` | Upload a PNG, JPEG, or WebP photo |
| `people.team_member_add` | PUT | `/api/v1/people/teams/{team_id}/members/{person_id}` | Add a person to a team |
| `people.team_member_remove` | DELETE | `/api/v1/people/teams/{team_id}/members/{person_id}` | Remove a person from a team |
| `people.team_members` | GET | `/api/v1/people/teams/{team_id}/members` | List active members of a team |
| `people.teams_create` | POST | `/api/v1/people/teams` | Create a team identity group and metadata row |
| `people.teams_delete` | DELETE | `/api/v1/people/teams/{team_id}` | Delete a team group and metadata row |
| `people.teams_list` | GET | `/api/v1/people/teams` | List teams from identity groups |
| `people.teams_update` | PATCH | `/api/v1/people/teams/{team_id}` | Update team description and lead |
| `people.update` | PATCH | `/api/v1/people/{id}` | Update a person or the caller's own profile |

## Connections

| Operation | Method | Path | Summary |
|-----------|--------|------|---------|
| `connections.approvers_list` | GET | `/api/v1/connections/{slug}/approvers` | List people and groups allowed to approve requests |
| `connections.approvers_set` | PUT | `/api/v1/connections/{slug}/approvers` | Replace the approvers for a service |
| `connections.call_log` | GET | `/api/v1/connections/call-log` | Read recent proxy calls |
| `connections.create` | POST | `/api/v1/connections` | Create a service catalogue entry |
| `connections.delete` | DELETE | `/api/v1/connections/{slug}` | Delete a service from the catalogue |
| `connections.get` | GET | `/api/v1/connections/{slug}` | Get service metadata without its secret |
| `connections.grant_create` | POST | `/api/v1/connections/grants` | Grant access directly to a person or group |
| `connections.grant_revoke` | DELETE | `/api/v1/connections/grants/{id}` | Revoke an access grant |
| `connections.grants_list` | GET | `/api/v1/connections/grants` | List grants visible to the caller |
| `connections.list` | GET | `/api/v1/connections` | List the service catalogue and the caller's access |
| `connections.my_access` | GET | `/api/v1/connections/my-access` | List the caller's active service grants |
| `connections.proxy` | POST | `/api/v1/connections/{slug}/proxy-call` | Call a service with the requested method and path |
| `connections.proxy_path` | GET | `/api/v1/connections/{slug}/proxy/{path}` | Proxy a request to a service path |
| `connections.proxy_root` | GET | `/api/v1/connections/{slug}/proxy` | Proxy a request to a service root |
| `connections.request_access` | POST | `/api/v1/connections/requests` | Request access to a service |
| `connections.request_approve` | POST | `/api/v1/connections/requests/{id}/approve` | Approve an access request and create its grant |
| `connections.request_deny` | POST | `/api/v1/connections/requests/{id}/deny` | Deny an access request |
| `connections.request_withdraw` | DELETE | `/api/v1/connections/requests/{id}` | Withdraw your own pending access request |
| `connections.requests_list` | GET | `/api/v1/connections/requests` | List requests visible to the caller |
| `connections.secret_set` | PUT | `/api/v1/connections/{slug}/secret` | Replace the encrypted upstream secret |
| `connections.update` | PUT | `/api/v1/connections/{slug}` | Update service metadata |

## Passwords

| Operation | Method | Path | Summary |
|-----------|--------|------|---------|
| `passwords.enroll` | POST | `/api/v1/passwords/enroll` | Create your vault account invite so you can choose a master password |
| `passwords.members` | GET | `/api/v1/passwords/members` | List vault accounts and whether each one is in the Shared vault |
| `passwords.shared_admin` | POST | `/api/v1/passwords/shared-admin` | Make yourself an admin of the Shared vault so you can let people in (passwords admins already in Shared) |
| `passwords.shared_admin_remove` | DELETE | `/api/v1/passwords/members/{id}/shared-admin` | Make an admin of the Shared vault a plain member again (admin) |
| `passwords.shared_remove` | DELETE | `/api/v1/passwords/members/{id}/shared` | Take a person out of the Shared vault, invited or confirmed; their own vault stays (admin) |
| `passwords.status` | GET | `/api/v1/passwords/status` | Show your vault account state and the Shared vault |
| `passwords.unenroll` | DELETE | `/api/v1/passwords/members/{id}` | Delete a person's vault account and every item in their personal vault; they can enroll again (admin) |

## Chat

| Operation | Method | Path | Summary |
|-----------|--------|------|---------|
| `chat.channel_archive` | DELETE | `/api/v1/chat-channels/{id}` | Archive a channel for everyone (chat admin); its messages are kept and chat.channel_unarchive brings it back |
| `chat.channel_unarchive` | POST | `/api/v1/chat-channels/{id}/unarchive` | Bring an archived channel back (chat admin) |
| `chat.channels` | GET | `/api/v1/chat-channels` | List Zulip channels available to the caller |
| `chat.channels_archived` | GET | `/api/v1/chat-channels/archived` | List archived channels, public and private (chat admin); chat.channel_unarchive brings one back |
| `chat.info` | GET | `/api/v1/chat-info` | Get the caller's chat account |
| `chat.messages` | POST | `/api/v1/chat-messages` | Read messages matching a Zulip narrow |
| `chat.request` | POST | `/api/v1/chat-request` | Send a request to the caller's Zulip API |
| `chat.send` | POST | `/api/v1/chat-send` | Send a Zulip channel or direct message |

## Docs

| Operation | Method | Path | Summary |
|-----------|--------|------|---------|
| `docs.access_request_withdraw` | DELETE | `/api/v1/docs/pages/{id}/access-requests` | Withdraw your pending access request on a page |
| `docs.attachment_get` | GET | `/api/v1/docs/attachments/{id}` | Download an attachment with its content type |
| `docs.attachment_upload` | POST | `/api/v1/docs/pages/{id}/attachments` | Upload a page attachment up to 20 MiB |
| `docs.comment_create` | POST | `/api/v1/docs/pages/{id}/comments` | Add a page comment |
| `docs.comment_resolve` | PUT | `/api/v1/docs/pages/{id}/comments/{comment_id}` | Resolve or reopen a page comment |
| `docs.comments_list` | GET | `/api/v1/docs/pages/{id}/comments` | List comments on a page |
| `docs.favorite_add` | PUT | `/api/v1/docs/pages/{id}/favorite` | Favorite a page |
| `docs.favorite_remove` | DELETE | `/api/v1/docs/pages/{id}/favorite` | Remove a page from favorites |
| `docs.favorites_list` | GET | `/api/v1/docs/me/favorites` | List favorite pages |
| `docs.page_create` | POST | `/api/v1/docs/spaces/{key}/pages` | Create a page from ProseMirror JSON or Markdown |
| `docs.page_get` | GET | `/api/v1/docs/pages/{id}` | Get a page as JSON or Markdown |
| `docs.page_list` | GET | `/api/v1/docs/spaces/{key}/pages` | List the ordered page tree of a space |
| `docs.page_move` | POST | `/api/v1/docs/pages/{id}/move` | Move or reorder a page |
| `docs.page_trash` | DELETE | `/api/v1/docs/pages/{id}` | Move a page and its descendants to trash |
| `docs.page_update` | PUT | `/api/v1/docs/pages/{id}` | Save a page with optimistic version checking |
| `docs.recent_list` | GET | `/api/v1/docs/me/recent` | List recently viewed pages |
| `docs.revision_unname` | DELETE | `/api/v1/docs/pages/{id}/versions/{n}/label` | Take the name off a saved version |
| `docs.revision_restore` | POST | `/api/v1/docs/pages/{id}/revisions/{version}/restore` | Restore a saved page revision |
| `docs.revisions_list` | GET | `/api/v1/docs/pages/{id}/revisions` | List a page's versions, the current one first and marked current |
| `docs.search` | GET | `/api/v1/docs/search` | Search visible pages by title and plain text, best match first |
| `docs.space_access_get` | GET | `/api/v1/docs/spaces/{key}/access` | Show who may open a space and whether each member or group may change it |
| `docs.space_access_update` | PUT | `/api/v1/docs/spaces/{key}/access` | Set a space's visibility and member lists |
| `docs.space_create` | POST | `/api/v1/docs/spaces` | Create a Docs space |
| `docs.space_update` | PATCH | `/api/v1/docs/spaces/{key}` | Update a space's name, description, or icon |
| `docs.spaces_list` | GET | `/api/v1/docs/spaces` | List spaces visible to the caller |
| `docs.template_create` | POST | `/api/v1/docs/spaces/{key}/templates` | Create a space template from a page |
| `docs.template_delete` | DELETE | `/api/v1/docs/templates/{id}` | Delete a template; pages made from it stay |
| `docs.template_update` | PATCH | `/api/v1/docs/templates/{id}` | Rename a template or change its description |
| `docs.template_use` | POST | `/api/v1/docs/templates/{id}/pages` | Create a page from a template |
| `docs.templates_list` | GET | `/api/v1/docs/spaces/{key}/templates` | List templates in a visible space |
| `docs.trash_list` | GET | `/api/v1/docs/trash` | List trashed pages in visible spaces |
| `docs.trash_purge` | POST | `/api/v1/docs/trash/{id}/purge` | Permanently delete a trashed page subtree |
| `docs.trash_restore` | POST | `/api/v1/docs/trash/{id}/restore` | Restore a trashed page subtree |

## Notifications

| Operation | Method | Path | Summary |
|-----------|--------|------|---------|
| `notify.apns_clear` | DELETE | `/api/v1/notify/apns` | Remove the Apple push setup and key; pushes stop, the inbox keeps working |
| `notify.apns_get` | GET | `/api/v1/notify/apns` | Show the Apple push setup of this server |
| `notify.apns_set` | PUT | `/api/v1/notify/apns` | Set up Apple push delivery with your team id, key id, bundle id and .p8 key |
| `notify.device_list` | GET | `/api/v1/notify/devices` | List the phones that receive your push notifications |
| `notify.device_register` | POST | `/api/v1/notify/devices` | Register this phone for push notifications; registering a known token moves it to you |
| `notify.device_remove` | DELETE | `/api/v1/notify/devices/{id}` | Stop push notifications to one of your phones, for example on sign-out |
| `notify.events` | GET | `/api/v1/notify/events` | Stream your new notifications and unread count as server-sent events |
| `notify.inbox` | GET | `/api/v1/notify/inbox` | List your notifications, newest first, with the unread count |
| `notify.inbox_read` | POST | `/api/v1/notify/inbox/read` | Mark some or all of your notifications read |
| `notify.preferences_get` | GET | `/api/v1/notify/preferences` | Show which notification kinds push to your phones, and your quiet hours |
| `notify.preferences_set` | PUT | `/api/v1/notify/preferences` | Choose which notification kinds push to your phones, and set quiet hours |
| `notify.send` | POST | `/api/v1/notify/send` | Send a notification to people's inboxes and phones (notify:send, which service modules hold) |
| `notify.test` | POST | `/api/v1/notify/test` | Send a test notification to your inbox and phones and report each phone's result |

## Mentions

| Operation | Method | Path | Summary |
|-----------|--------|------|---------|
| `mentions.notify` | POST | `/api/v1/mentions/notify` | Tell the people a text mentions, as the caller, with a link to where the text is |
| `mentions.search` | GET | `/api/v1/mentions/search` | Find people, pages and tasks to mention, best match first, as the caller may see them |

The mention markup, `@[Name](person:<id>)`, and who is notified are in [contract/mentions.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/mentions.md).

## Service modules

| Operation | Method | Path | Summary |
|-----------|--------|------|---------|
| `services.backup_delete` | DELETE | `/api/v1/services/{id}/backups/{file}` | Delete a backup services.backup made (admin) |
| `services.backups_list` | GET | `/api/v1/services/backups` | List the backups kept on the server, newest first, for every module or one (admin) |
| `services.catalog` | GET | `/api/v1/services/catalog` | List the add-on modules this server offers and whether each is installed |
| `services.get` | GET | `/api/v1/services/{id}` | Get one service module |
| `services.install` | POST | `/api/v1/services` | Install a service module from its manifest, a manifest URL or an image (admin) |
| `services.list` | GET | `/api/v1/services` | List installed service modules with their status |
| `services.logs` | GET | `/api/v1/services/{id}/logs` | Read the last lines a service module wrote (admin) |
| `services.remove` | DELETE | `/api/v1/services/{id}` | Remove a service module; with purge=true also drop its schema, database role and secrets (admin) |
| `services.secret_set` | PUT | `/api/v1/services/{id}/secrets/{name}` | Set one of a service module's declared secrets and restart it with the value (admin) |
| `services.secret_unset` | DELETE | `/api/v1/services/{id}/secrets/{name}` | Forget the value set for one of a service module's declared secrets; it restarts with a newly generated one (admin) |
| `services.set_enabled` | PATCH | `/api/v1/services/{id}` | Turn a service module on or off, as Settings, Modules does (admin) |
| `services.update` | PUT | `/api/v1/services/{id}` | Update a service module: a new manifest, or its source read again, then a redeploy (admin) |

Each installed service module adds its own operations, with ids `<module>.<name>`; see [Service modules](../build/service.md).

## Builder (platform)

| Operation | Method | Path | Summary |
|-----------|--------|------|---------|
| `platform.apis.create` | POST | `/api/v1/platform/apis` | Create a config API and its table |
| `platform.apis.delete` | DELETE | `/api/v1/platform/apis/{slug}` | Archive a config API (keeps its records), or purge it with ?mode=purge (admin; drops its table) |
| `platform.apis.get` | GET | `/api/v1/platform/apis/{slug}` | Get a config API's spec |
| `platform.apis.list` | GET | `/api/v1/platform/apis` | List config APIs, archived ones included |
| `platform.apis.openapi` | GET | `/api/v1/platform/apis/{slug}/openapi.json` | The OpenAPI document of a config API's routes |
| `platform.apis.revisions` | GET | `/api/v1/platform/apis/{slug}/revisions` | List the saved revisions of a config API, newest first |
| `platform.apis.types` | GET | `/api/v1/platform/apis/{slug}/types.ts` | TypeScript types of a config API's records and bodies |
| `platform.apis.update` | PUT | `/api/v1/platform/apis/{slug}` | Save a new revision of a config API's spec and migrate its table (restores an archived API) |
| `platform.apis.validate` | POST | `/api/v1/platform/apis/_validate` | Check a spec and show the table changes saving it would make, without saving |
| `platform.layout.base` | GET | `/api/v1/platform/layout/base` | The stored base layout every overlay applies to |
| `platform.layout.base_set` | PUT | `/api/v1/platform/layout/base` | Replace the base layout (admin) |
| `platform.layout.inputs` | GET | `/api/v1/platform/layout` | The caller's layout inputs: base version, overlays in order and plugins |
| `platform.layout.mine` | GET | `/api/v1/platform/layout/me` | The caller's own layout overlay |
| `platform.layout.mine_set` | PUT | `/api/v1/platform/layout/me` | Replace the caller's own layout overlay |
| `platform.layout.overlay` | GET | `/api/v1/platform/layout/overlays/{slug}` | Get an org or audience overlay |
| `platform.layout.overlay_delete` | DELETE | `/api/v1/platform/layout/overlays/{slug}` | Delete an org or audience overlay (admin) |
| `platform.layout.overlay_put` | PUT | `/api/v1/platform/layout/overlays/{slug}` | Create or replace an org or audience overlay (admin) |
| `platform.layout.overlays` | GET | `/api/v1/platform/layout/overlays` | List the org and audience overlays |
| `platform.layout.resolved` | GET | `/api/v1/platform/layout/resolved` | The caller's layout with every overlay and plugin applied |
| `platform.plugins.delete` | DELETE | `/api/v1/platform/plugins/{id}` | Delete a plugin and every version of it (admin) |
| `platform.plugins.get` | GET | `/api/v1/platform/plugins/{id}` | Get one plugin with its versions |
| `platform.plugins.list` | GET | `/api/v1/platform/plugins` | List plugins: all of them for admins, the enabled ones that reach the caller for others |
| `platform.plugins.put` | PUT | `/api/v1/platform/plugins/{id}` | Register a plugin, or rename it (admin) |
| `platform.plugins.update` | PATCH | `/api/v1/platform/plugins/{id}` | Enable or disable a plugin, set its audience or its current version (admin) |
| `platform.plugins.version_add` | POST | `/api/v1/platform/plugins/{id}/versions` | Add a version: a remote entry URL (JSON) or a built .zip / .tar.gz bundle (multipart field bundle, or the raw body); it becomes current (admin) |
| `platform.plugins.version_delete` | DELETE | `/api/v1/platform/plugins/{id}/versions/{version}` | Delete one version of a plugin; the current version cannot be deleted (admin) |
| `platform.settings.get` | GET | `/api/v1/platform/settings/{key}` | Get one platform setting |
| `platform.settings.list` | GET | `/api/v1/platform/settings` | List the platform settings with their values and schemas |
| `platform.settings.reset` | DELETE | `/api/v1/platform/settings/{key}` | Reset a platform setting to its default (admin) |
| `platform.settings.set` | PUT | `/api/v1/platform/settings/{key}` | Set a platform setting (admin) |
