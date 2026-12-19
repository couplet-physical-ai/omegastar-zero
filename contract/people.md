# People: invite links and emails

The `people.*` operations for invite links and a person's emails: what the app (`app/src/modules/people`, `app/src/auth/Join.tsx`), `omzero people …` and the MCP tools send and expect. The server is `server/src/modules/people`; sign-in by any email is in `server/src/modules/identity`.

Status: v0.2.2. A change here changes `app/src/modules/people/types.ts`, `people-api.ts` and `app/src/auth/Join.tsx` with it.

## Shapes

Times are RFC 3339 UTC. Emails are trimmed and lowercased by the server.

```text
Person          { …, email, secondary_emails: [string], joined_at: time | null, invite: InviteStatus | null }
InviteStatus    { id, state: "open" | "expired", email_editable, created_at, expires_at }
IssuedInvite    { id, url, email_editable, expires_at }
CreatedPerson   { …Person, invite_link: IssuedInvite | null }
InviteOptions   { expires_in_days?: 1..30 (default 7), email_editable?: bool (default false) }
PersonEmail     { email, primary: bool }
InviteView      { name, email, email_editable, expires_at, server, invited_by: string | null, password }
```

| Field | Rule |
|-------|------|
| `Person.email` | The primary email. Sign-in, notifications, the ERP, Sign and the bundled services use it. It is also the Keycloak email and username. |
| `Person.secondary_emails` | Other emails, oldest first. Each one signs in like the primary one and finds the person in search. Kept in `omz.people_emails` and in the Keycloak user attribute `secondary_emails`. |
| `Person.joined_at` | `null` while the person is invited. Set when they accept an invite, or at creation when they are added with a password. People who existed before v0.2.2 count as joined. |
| `Person.invite` | The latest link that was neither used nor withdrawn, while `joined_at` is `null`. `state` is `expired` once `expires_at` passed. The link itself is never shown again. |
| `IssuedInvite.url` | `<public URL>/join/<token>`. The public URL is the one Access keeps (`https://<domain>`, or `https://<ip>:<port>` on a server without a domain), else the host the admin's request came to. Shown only in the answer that made it. |
| `InviteView.server` | The host people open the server at, such as `work.example.com`. |
| `InviteView.password` | The link's one-time password, for a hidden field. It is derived from the token; the server stores neither, only the token's SHA-256, and Keycloak never holds it. |

An email belongs to at most one person, as primary or secondary: anything else is `409 email_taken`.

## Operations

All under `/api/v1/people`. Errors use the [error envelope](errors.md). `{id}` in the invite, email and delete routes is a person id or any of the person's emails.

| Op | Method and path | Body | Answer |
|----|-----------------|------|--------|
| `people.create` | `POST /` | `{name, email, …, password?, invite?: InviteOptions}` | `201` CreatedPerson. Without `password` the person is invited and `invite_link` is set; `password` and `invite` together are `400 password_or_invite`. |
| `people.invite` | `POST /{id}/invite?expires_in_days=&email_editable=` | | `201` IssuedInvite. Any earlier link of the person stops working. `409 already_joined`, `409 person_inactive`, `400 invalid_expiry`. Needs `people:write`. |
| `people.invite_revoke` | `DELETE /{id}/invite` | | `204`; `404` when no link waits. Needs `people:write`. |
| `people.invite_open` | `POST /invites/open` | `{token}` | InviteView. No sign-in needed. |
| `people.invite_accept` | `POST /invites/accept` | `{token, password, email?, new_password?}` | Without `new_password`: `403 password_change_required`. With it: `200 {session, user}` and the `omz_session` cookie, as `auth.login` answers. No sign-in needed. |
| `people.emails` | `GET /{id}/emails` | | page of PersonEmail, the primary one first. Needs `people:read`. |
| `people.email_add` | `POST /{id}/emails` | `{email}` | `201` page of PersonEmail. |
| `people.email_remove` | `DELETE /{id}/emails/{email}` | | page of PersonEmail. `409 primary_email` for the primary one; `404` when the person has no such email. |
| `people.email_primary` | `POST /{id}/emails/{email}/primary` | | page of PersonEmail. The old primary email stays as a secondary one. `404` when it is not one of the person's emails. |
| `people.delete` | `DELETE /{id}` | | `204`. Deletes the person for good: see [Deleting a person](#deleting-a-person). `409 self` for the caller, `409 last_admin` for the last active admin, `404` for no such person. Needs `people:admin`. |

The person themself or anyone with `people:write` may add, remove and promote emails. The server does not send a confirmation message to a new address.

### Invite link errors

`people.invite_open` and `people.invite_accept` answer:

| Status and code | When | The page says |
|-----------------|------|---------------|
| `404 not_found` | No invite has this token. | The link is not valid. |
| `410 invite_used` | The link was accepted. | Sign in with your email and the password you chose. |
| `410 invite_expired` | `expires_at` passed. | Ask for a new link. |
| `410 invite_revoked` | A newer link replaced it, an admin withdrew it, or the person was deactivated. | Ask for a new link. |
| `401 unauthorized` | `password` is not the link's one-time password. | |
| `400 email_locked` | `email` differs and the invite does not let the person change it. | |
| `409 email_taken` | The new `email` is already someone's. | |

## Deleting a person

`people.delete` works on active and inactive people alike. In order:

1. Refuses the caller (`409 self`), and a person who is an active admin when no other active person is one (`409 last_admin`).
2. Deletes the Keycloak user; a user Keycloak no longer has counts as deleted.
3. Deactivates the chat account and deletes the Vaultwarden account. A failure there is logged and does not stop the delete.
4. Runs one transaction. It deletes the person's sessions, API keys, notification devices, inbox and preferences, and their own sidebar and layout. It deletes the `omz.people` row, and its `people_emails` and `people_invites` rows go with it. `manager_id` and team and department `lead_id` become null where they named the person. It records `people.delete` with target `person:<id>` and data `null`.

Docs keeps what the person made with the person column set to null (`ON DELETE SET NULL`, migration 8023). Their reactions, stars, watches, visits, mentions of them and access requests are deleted. The app shows a null author as "Deleted user". Tasks switches the person's engine user off at its next people sync and `erp.admin_users_sync` turns off their ERP user; Sign and Meetings are reached only through the server. Service modules subscribed to `person.deleted` get it, from the audit entry.

## The join page

`/join/<token>` is a page of the web app. It calls `people.invite_open`, shows "You've been invited to `<server>`" with the email (read-only unless `email_editable`) and keeps `password` in a hidden field. Continue calls `people.invite_accept` without `new_password`; on `403 password_change_required` it asks for the person's own password and calls it again with `new_password`. Once signed in it offers to add a passkey when `auth.providers` says passkeys work (`me.passkey_register` with `return: "/"`), else it opens the app.

## Sign-in with any email

`auth.login` takes the primary email or any secondary one. When Keycloak does not know the typed email, the server looks for the one account whose `secondary_emails` attribute holds it and signs in with that account's primary email. Keycloak's own pages (passkeys, Google) still match the primary email only.

## Audit

`people.invite_create` (`invite_id`, `expires_at`, `email_editable`, `replaced`), `people.invite_revoke`, `people.invite_accept` (`invite_id`, `email_changed`), `people.email_add` and `people.email_remove` (`email`), `people.email_primary` (`fields: ["email"]`, `from`, `to`; also when a person changes the email while accepting an invite). Service modules that follow people get `people.email_primary` as `person.updated`. `people.delete` (no data: only the actor, the person's id in the target and the time) reaches them as `person.deleted`. No entry holds a token or a password.
