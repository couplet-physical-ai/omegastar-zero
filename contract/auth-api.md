# Sign-in API: passwords, passkeys, handoff and recovery

Passwords and passkeys live in Keycloak, behind the server's `/kc` proxy. The server never sees a passkey's private key. The browser runs the WebAuthn ceremony on Keycloak's own pages, and the app gets a session from the code Keycloak returns to `/api/auth/callback`.

Every endpoint here is also an MCP tool and an `omzero` command. Only the ceremonies need a browser.

## When passkeys are available

Browsers allow passkeys only for a domain name over HTTPS, or `localhost`, so passkeys need a domain. Each time the public URL changes, the server sets Keycloak's passwordless policy for it. The relying party id is the host, with conditional UI on and a resident key and user verification required.

On a server reached by IP address, passkeys are off. `GET /api/auth/providers` answers `passkey: false`, and `GET /api/me/security` answers `passkeys_available: false` with `unavailable_reason: "no_domain"`. The endpoints that start a ceremony answer `409 passkeys_unavailable`. Giving the server a domain turns them on.

## Signing in

| Operation | Request | Answer |
|-----------|---------|--------|
| `auth.providers` | `GET /api/auth/providers` | `{"password": true, "google": false, "passkey": true}` |
| `auth.login` | `POST /api/auth/login` `{"email", "password", "new_password"?}` | `200 {"session", "user"}` |
| `auth.passkey_start` | `GET /api/auth/passkey/start?return=/path` | `303` to Keycloak's sign-in page |
| `auth.callback` | `GET /api/auth/callback?code&state` (Keycloak calls it) | `303` to `return` with the session cookie |

- `auth.login` checks the password with Keycloak; a wrong one, or an account without a password, is `401 invalid_credentials`. `email` may be any of the person's emails: when Keycloak does not know it, the server signs in the one account whose `secondary_emails` attribute holds it ([contract/people.md](people.md#sign-in-with-any-email)). A temporary password, as after an admin reset, is `403 password_change_required`: send the same request again with `new_password` and the server makes it the permanent password and signs in. When Keycloak wants another step first, such as a profile update, it is `403 account_not_ready`: sign in from the web app's sign-in page.
- `auth.passkey_start` always shows Keycloak's sign-in page, even when the browser is still signed in to Keycloak. That page offers the passkeys the browser holds for this server and, below them, a password form. `return` is an app path (`400 invalid_return`). Without passkeys the browser lands on `/?login_error=passkeys_unavailable`; a cancelled ceremony lands on `/?login_error=access_denied`.

## Handoff: desktop, mobile and the CLI

An app that is not a browser lets the system browser sign in for it.

1. `POST /api/auth/handoff` `{"method": "passkey"}` (or `"google"`) answers `201`: `{"id", "url", "poll_token", "expires_at"}`. Keep `poll_token` secret; the server stores only its hash.
2. Open `url` (`/api/auth/handoff/{id}/open`, operation `auth.handoff_open`) in the system browser. It redirects into Keycloak; after the ceremony the browser shows a page saying to return to the app.
3. Call `POST /api/auth/handoff/{id}/claim` `{"poll_token"}` every two seconds. It answers `202 {"status": "pending"}` until the browser is done, then `200` with the same body as `auth.login`, once. After that, or with a wrong token, it is `404`. A handoff lasts ten minutes; then it is `410 handoff_expired`.

Google answers `409 google_unavailable` when Google sign-in is off. `omzero login <server> --passkey` and `--google` run this flow.

## Your own sign-in methods

These need a signed-in person (a session or that person's API key); local root access is refused.

| Operation | Request | Answer |
|-----------|---------|--------|
| `me.security` | `GET /api/me/security` | the security object below |
| `me.passkeys_list` | `GET /api/me/passkeys?limit&cursor` | `{"items": [passkey], "next_cursor"}` |
| `me.passkey_register` | `POST /api/me/passkeys/register` `{"return"?}` | `200 {"url"}` to open in a browser |
| `me.passkey_rename` | `PATCH /api/me/passkeys/{id}` `{"label"}` | `200` passkey |
| `me.passkey_delete` | `DELETE /api/me/passkeys/{id}` | `204` |
| `me.password_set` | `POST /api/me/password` `{"current"?, "new"}` | `204` |
| `me.password_remove` | `DELETE /api/me/password` | `204` |

```json
{
  "password": true,
  "password_temporary": false,
  "passkeys": [{"id": "5c1f…", "label": "Work laptop", "created_at": "2026-12-16T08:30:00Z", "last_used_at": null}],
  "passkeys_available": true,
  "unavailable_reason": null,
  "linked": ["google"]
}
```

- `me.passkey_register` answers a Keycloak URL that runs the `webauthn-register-passwordless` action for this person. Keycloak asks them to sign in first if needed. Afterwards the browser lands on `return` with `?passkey=added`, `cancelled`, `error`, or `wrong_account` when someone else signed in at Keycloak. Without `return` it shows a page saying to return to the app.
- A label is 1 to 100 characters (`400 invalid_label`). `last_used_at` is null: Keycloak does not record it.
- Nobody can remove their last way in. Deleting the only passkey of an account without a password, or Google sign-in it can use, is `409 last_credential`.
- `me.password_set` changes the password, with `current` checked (`403 wrong_password`), or sets a first one on a passkey-only account. Setting a first password needs a session, not an API key (`403 session_required`). An empty new password is `400 invalid_password`, and Keycloak's password policy may refuse it (`400 rejected`).
- `me.password_remove` needs at least one passkey (`409 passkey_required`); without a password it is `404`. From then on the account signs in with passkeys only.

## Admins: recovering someone's account

These need `access:read` to look and `access:admin` to change, or local root access.

| Operation | Request | Answer |
|-----------|---------|--------|
| `access.user_security` | `GET /api/v1/access/users/{id}/security` | the security object |
| `access.user_password_reset` | `POST /api/v1/access/users/{id}/password` `{"password"?, "temporary"?}` | `200 {"password", "temporary"}` |
| `access.user_passkeys_clear` | `DELETE /api/v1/access/users/{id}/passkeys` | `200 {"removed"}` |

- A reset without `password` makes one up and answers it, once; with `password` the answer's `password` is null. `temporary` is true unless sent as false, and then the person chooses a new password when they next sign in. Their passkeys stay.
- Clearing passkeys, as after a lost device, is `409 last_credential` when the person would have no way in: reset their password first.
- On the server machine, `sudo omzero admin reset-password <email>` resets with local root access and prints the temporary password, and `sudo omzero admin clear-passkeys <email>` clears passkeys. This is how an operator gets back in after losing every admin account.

Every change here is written to the audit log as `access.password.change`, `access.password.set`, `access.password.remove`, `access.password.reset`, `access.passkey.rename`, `access.passkey.delete` or `access.passkeys.clear`, with the person as the target.

## MCP hints

Reads are read-only. Deleting a passkey, removing a password, clearing passkeys, setting a password and resetting one are marked destructive, so clients ask before calling them.
