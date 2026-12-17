# Access

Access is sign-in and authorization: accounts, sessions, API keys, roles and groups. Accounts live in the bundled Keycloak, in the realm `omz`.

![Roles and their permissions](../assets/screens/access-roles.png)

## Sign-in

- **Email and password** through `POST /api/auth/login`, which sets the session cookie `omz_session`. The desktop app and the CLI send the session as `Authorization: Bearer omz_s_…` instead. Any of a person's [emails](people.md#emails) works, not only the primary one.
- **Invite links**: a new person's first sign-in, through `/join/<token>`, which asks them to choose a password. See [Inviting people](people.md#inviting-people).
- **Google**, when it was set up during [install](../install.md#6-google-sign-in-optional). The browser goes through `/api/auth/google/start`, Keycloak and Google, and comes back to `/api/auth/callback`.
- `GET /api/auth/providers` tells which methods are on. `POST /api/auth/logout` ends the session.
- **Passkeys**, once the server has an active domain: browsers refuse them on a server reached by an IP address. The sign-in page then offers **Sign in with a passkey** first. The web app goes through `/api/auth/passkey/start`. The desktop and phone apps open the system browser through `/api/auth/handoff` and collect the session when it finishes. Google sign-in in the apps takes the same route.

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

An admin resets the password of someone who lost it with **Reset password** on their entry under **Access → People & roles**, with `omzero access user-password-reset <id>`, or over MCP. The server makes up a temporary password and shows it once. The person signs in with it and chooses a new one; their passkeys stay. For a lost phone or laptop, the admin removes the person's passkeys instead with **Clear passkeys**, after making sure they still have a password.

When no admin can sign in, root on the server machine can still reset any password:

```sh
sudo omzero admin reset-password ada@example.com
sudo omzero admin clear-passkeys ada@example.com
```

Both use the server's [local root access](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/server-api.md#local-root-access), so they work without a profile and without signing in. Every reset and removal is in the audit log.

## API keys

Personal API keys look like `omz_k_…` and are sent as `Authorization: Bearer omz_k_…`. Each key has scopes, which must be a subset of the owner's own roles and permissions; by default a new key gets all of them. The server stores only a hash, so the token is shown once when the key is made.

Create keys under **Settings → API keys** in the app, or:

```sh
omzero keys create --data '{"name": "build agent", "scopes": ["people:read", "connections:read"]}'
omzero keys list
omzero keys delete 0193…
```

`omzero login` makes a key for the CLI on its own.

![API keys in Settings](../assets/screens/settings-keys.png)

## Roles and groups

- **Roles.** The built-in `admin`, `member` and `guest`, one permission role per module and level (such as `docs:write`), and custom roles that you make from any set of permissions. The Access page shows them as a matrix of modules against read, write and admin.
- **People & roles.** Each person's roles and the permissions they add up to.
- **Groups.** Teams and departments from [People](people.md), plus any other group. A group can grant roles to all its members.

## Permissions

| Permission | Allows |
|------------|--------|
| `access:read` | List users, roles, permissions, groups and their members. |
| `access:read` | See how a person signs in: password, passkeys and linked accounts. |
| `access:admin` | Create, change and delete custom roles and groups, change group members, and set the roles of people and groups. |
| `access:admin` | Reset a person's password and remove their passkeys. |

Managing your own API keys needs no permission.
