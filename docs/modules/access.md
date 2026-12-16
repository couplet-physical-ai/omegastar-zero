# Access

Access is sign-in and authorization: accounts, sessions, API keys, roles and groups. Accounts live in the bundled Keycloak, in the realm `omz`.

![Roles and their permissions](../assets/screens/access-roles.png)

## Sign-in

- **Email and password** through `POST /api/auth/login`, which sets the session cookie `omz_session`. The desktop app and the CLI send the session as `Authorization: Bearer omz_s_…` instead.
- **Google**, when it was set up during [install](../install.md#6-google-sign-in-optional). The browser goes through `/api/auth/google/start`, Keycloak and Google, and comes back to `/api/auth/callback`.
- `GET /api/auth/providers` tells which methods are on. `POST /api/auth/logout` ends the session.
- **Passkeys**, once the server has an active domain: browsers refuse them on a server reached by an IP address. The sign-in page then offers **Sign in with a passkey** first. The web app goes through `/api/auth/passkey/start`. The desktop and phone apps open the system browser through `/api/auth/handoff` and collect the session when it finishes. Google sign-in in the apps takes the same route.

**Settings → Security** shows how you sign in. Add, rename or delete a passkey there, change or set your password, or stop using a password once you have a passkey. The server never lets you remove your last way in.

An admin helps someone who is locked out from their entry under **Access → People & roles**. **Reset password** shows a new password once; by default it is temporary, and the person chooses their own at the next sign-in. **Clear passkeys** removes their passkeys after a lost device, once they have a password to sign in with.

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
| `access:admin` | Create, change and delete custom roles and groups, change group members, and set the roles of people and groups. |

Managing your own API keys needs no permission.
