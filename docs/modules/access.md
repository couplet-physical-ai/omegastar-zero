# Access

Access is sign-in and authorization: accounts, sessions, API keys, roles and groups. Accounts live in the bundled Keycloak, in the realm `omz`.

![Roles and their permissions](../assets/screens/access-roles.png)

## Sign-in

- Email and password, through `POST /api/auth/login`, which sets the session cookie `omz_session`. The desktop app and the CLI send the session as `Authorization: Bearer omz_s_…` instead. Any of a person's [emails](people.md#emails) works, not only the primary one.
- Invite links: a new person's first sign-in, through `/join/<token>`, which asks them to choose a password. See [Inviting people](people.md#inviting-people).
- Google, when it was set up during [install](../install.md#6-google-sign-in-optional). The browser goes through `/api/auth/google/start`, Keycloak and Google, and comes back to `/api/auth/callback`.
- `GET /api/auth/providers` tells which methods are on. `POST /api/auth/logout` ends the session.
- Passkeys, once the server has an active domain: browsers refuse them on a server reached by an IP address. The sign-in page then offers **Sign in with a passkey** first. The web app goes through `/api/auth/passkey/start`. The desktop and phone apps open the system browser through `/api/auth/handoff` and collect the session when it finishes. Google sign-in in the apps takes the same route.

**Settings → Security** shows how you sign in. Add, rename or delete a passkey there, change or set your password, or stop using a password once you have a passkey. The server never lets you remove your last way in.

The full API is in [contract/auth-api.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/auth-api.md).

## Passkeys

A passkey signs you in with your fingerprint, face or device PIN instead of a password. Browsers allow passkeys only for a domain name, so a server reached by IP address does not offer them. `GET /api/me/security` then answers `passkeys_available: false` with the reason `no_domain`. They come on by themselves once the server has a domain.

To go passwordless:

1. Sign in once with your password.
2. Add a passkey in your account settings, or with `omzero account passkeys add`. The server sends your browser to Keycloak, where your device creates the passkey, and then back to the app.
3. Sign out and sign in again with the passkey.
4. Optionally, stop using a password, in the same settings or with `omzero account password --remove`. From then on only your passkeys sign you in.

You can name, rename and delete passkeys. The last way into an account cannot be deleted: with no password and one passkey, deleting it answers `409 last_credential`. Add a second passkey or set a password first.

The desktop and mobile apps and `omzero login --passkey` use the system browser for the ceremony. The app asks the server for a link and opens it, then collects the session once you are done.

## Passwords

Change your password in your account settings, or with `omzero account password`, giving the current one first. On a passkey-only account the same command sets a first password; this needs a signed-in session, not an API key. `omzero account password --remove` stops using it, which needs at least one passkey. Keycloak's password policy applies to every new password.

## Locked out

An admin resets a lost password with **Reset password** on the person's entry under **Access → People & roles**. The CLI does it with `omzero access user password reset <id>`, and MCP does too. The server makes up a temporary password and shows it once. The person signs in with it and chooses a new one; their passkeys stay. For a lost phone or laptop, the admin removes the person's passkeys instead with **Clear passkeys**, after making sure they still have a password.

When no admin can sign in, root on the server machine can still reset any password:

```sh
sudo omzero admin reset-password ada@example.com
sudo omzero admin clear-passkeys ada@example.com
```

Both use the server's [local root access](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/server-api.md#local-root-access), so they work without a profile and without signing in. Every reset and removal is in the audit log.

## API keys

Personal API keys look like `omz_k_…` and are sent as `Authorization: Bearer omz_k_…`. Each key has scopes, which must be a subset of the owner's own roles and permissions; by default a new key gets all of them. The server stores only a hash, so the token is shown once when the key is made.

Create keys under **Settings → My API keys** in the app, or:

```sh
omzero keys create --data '{"name": "build agent", "scopes": ["people:read", "connections:read"]}'
omzero keys list
omzero keys delete 0193…
```

`omzero login` makes a key for the CLI on its own.

**Settings → Connect an agent**, also in the account menu, makes a key for a coding agent in one click. It shows a prompt that connects the agent to the server. See [Connect an agent](../agents/mcp.md#connect-an-agent-from-the-app). Its keys are named `Coding agent (<date and time>)` and are revoked under **Settings → My API keys** like any other.

A key made without scopes of its own follows its owner: Connect an agent, `omzero login` and `POST /api/keys` without `scopes` make such keys. It holds what its owner holds at each use, so it reaches modules added later. A key made with scopes keeps exactly those, and so do keys made on earlier versions. `GET /api/keys`, `omzero --json keys list` and the MCP keys_list tool show three fields for each key (the `omzero keys list` table keeps the columns it had in v0.2.5):

- `follows_owner`: the key follows its owner.
- `cannot_reach`: the enabled modules, by name, that came after the key was made, that its owner can use and that the key holds no permission of. A key that follows its owner or holds `admin` has none.
- `current`: the key that makes this request. A session sees `false` for every key.

**Settings → My API keys** shows a key with modules it cannot reach with the line "Made before CRM, Drive and Expenses were added: this key cannot reach them." and a **Reconnect** button. Reconnect makes a new key that follows its owner and shows the prompt for the agent, as Connect an agent does. Then it offers to revoke the old key, with the usual confirmation, since an agent may still be using it.

![API keys in Settings](../assets/screens/settings-keys.png)

## Roles and groups

- Roles: the built-in `admin`, `member` and `guest`, one permission role per module and level (such as `docs:write`), and custom roles that you make from any set of permissions. The Access page shows them as a matrix of modules against read, write and admin. Under the matrix it lists each module's own permissions, such as `drive:share_public` and `erp:approve`, with what each allows.
- People & roles: each person's roles and the permissions they add up to.
- Groups: teams and departments from [People](people.md), plus any other group. A group can grant roles to all its members.

### When a change takes effect

A change made through the server takes effect on the person's next request, from the app, the API, `omzero` or MCP. Roles, a role's permissions, groups and their roles, team and department changes, and switching off or deleting a person all count. Their sessions and API keys follow the change on the next request too.

The server keeps each person's roles, groups and account state for up to a minute, so most requests do not wait on Keycloak. A change made in Keycloak's own admin console therefore takes effect within a minute, as in v0.2.5.

## Permissions

| Permission | Allows |
|------------|--------|
| `access:read` | List users, roles, permissions, groups and their members. |
| `access:read` | See how a person signs in: password, passkeys and linked accounts. |
| `access:admin` | Create, change and delete custom roles and groups, change group members, and set the roles of people and groups. |
| `access:admin` | Reset a person's password and remove their passkeys. |

Managing your own API keys needs no permission.
