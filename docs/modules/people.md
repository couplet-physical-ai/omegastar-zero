# People

People is the directory: everyone with an account, their profile, teams, departments and who reports to whom.

![The directory](../assets/screens/people-directory.png)

## What it does

- Directory: search by name, title or email, and filter by team, department and manager. Switch between cards and a list.
- Profiles: name, title, department, teams, manager, phone, location, time zone, pronouns, a short bio, a status with an emoji, a start date and a photo. Without a photo, the server draws initials.
- Org chart: the tree of active people built from manager links. Expand or collapse a person's reports.
- Teams and departments: each one is a group in Keycloak, so it can carry roles in [Access](access.md). Each can have a description and a lead.
- Adding people: creating a person creates the sign-in account, the profile, the chat account and the vault invite in one step. When the chat or vault step fails, the person is still created and their profile shows the provisioning status.
- Invite links: add a person without a password and you get one link to send them. It opens a page that says they were invited, shows their email, and asks them to choose their own password. Then they are signed in and can add a passkey. See [Inviting people](#inviting-people).
- More than one email: a person can have several emails. One is primary; every one of them signs in and finds the person in search. See [Emails](#emails).
- Deactivating people disables sign-in and the bundled service accounts, and hides the person from the directory unless you ask for inactive people.
- Deleting people removes them for good. See [Deleting people](#deleting-people).

![Org chart](../assets/screens/people-org-chart.png)

## Inviting people

**People → Add person** offers two ways to sign in the first time:

- With **Invite link**, the default, the page shows the link with a **Copy link** button after **Add and get link**. Send it however you like. Choose how long it works (1 to 30 days, 7 by default) and whether the person may use another email than the one you typed.
- With **A password I share**, the page shows a password once, for you to hand over.

The link looks like `https://work.example.com/join/<token>`. On a server without a domain it uses the server's address, such as `https://203.0.113.7:7443/join/<token>`. Opening it shows "You've been invited to work.example.com" with the email. **Continue** asks for a new password, then signs the person in, offers to add a passkey when the server has a domain, and opens the app.

- A link works once. Afterwards, or once it expires, the page says so and what to do next.
- Until the person joins, the directory shows them as **Invited** (or **Invite expired**) instead of **Joined**. **Copy invite link** in their row, or on their profile, makes a new link; the old one stops working at once. **Withdraw invite link** on the profile stops it without a new one.
- The server keeps only a hash of the link's token. The link carries a one-time password derived from the token; neither the database nor Keycloak holds it, so an old link cannot sign anyone in.
- Making, using and withdrawing links are in the audit log, without the link.

## Deleting people

**Delete person…** on a profile, or in the menu of a person's row in the directory, deletes them for good. Admins also see it for people in **Show inactive**. The dialog asks you to type the person's name or one of their emails first. Then the app goes back to the directory and says the person was deleted.

- The sign-in account goes, so the person is signed out at once and cannot sign in again. Their sessions and API keys go too. An active person can be deleted without being deactivated first.
- Their chat account is deactivated (Zulip cannot delete accounts) and their password vault account is deleted, with its personal items; items in shared collections stay. Tasks switches their engine user off at its next people sync, and the ERP's users sync (`omzero erp admin users sync`) turns off their ERP user. Sign and Meetings are reached only through the server, so their accounts there can no longer be used.
- With Drive installed, their files go to a receiver first: see [Their Drive files](#their-drive-files).
- Their profile, photo, emails, invite links and team and department places are deleted. People who reported to them have no manager, and teams or departments they led have no lead.
- What they made stays: pages, comments, versions, files, tasks and documents. Docs shows **Deleted user** as the author.
- Service modules that follow people get `person.deleted`.
- You cannot delete yourself (`409 self`), or the last active admin (`409 last_admin`): make someone else an admin first.
- The audit log records `people.delete` with who did it, the person's id and the time, and nothing else about the person.

```sh
omzero people delete lin@example.com
```

The MCP tool is `people_delete`.

### Their Drive files

With [Drive](drive.md) on, the delete dialog asks who gets the person's files. It is you, the admin doing the delete, unless you pick someone else. The person's files move into a folder named after them, which shows at the top of the receiver's My drive. What they shared with others stays shared, their links keep working, and the receiver can copy the files or delete the folder later. [When a person is deleted](drive.md#when-a-person-is-deleted) has the details.

The API, MCP and the CLI take the receiver as `receiver`, a person id or email, and leave it out for the caller:

```sh
omzero people delete lin@example.com --receiver ada@example.com
omzero api DELETE '/api/v1/people/lin@example.com?receiver=ada@example.com'
```

```json
{"name": "people_delete", "arguments": {"id": "lin@example.com", "receiver": "ada@example.com"}}
```

Without `receiver` the delete answers as it always did (`204`), whatever Drive's state. When Drive cannot hand the files to you then, they wait for an admin as a pending hand-over; see [When a person is deleted](drive.md#when-a-person-is-deleted). Only a delete with `receiver` can be refused for the files, and then nothing is deleted:

- A receiver who is the person themself, inactive or unknown is refused with `400 drive_receiver_invalid`, with `error.fields.receiver`.
- With Drive installed but turned off or still starting, deleting someone who has used Drive answers `409 drive_off` or `409 drive_not_ready`. Turn Drive on and delete again.
- When the file engine fails during the hand-over, the answer is `502 drive_handover_failed`.
- Without Drive installed, `receiver` is checked and otherwise ignored.

## Emails

Each person has one primary email and any number of others. The primary email gets notifications and is the one the ERP, Sign and the bundled services use; it is also the account's username.

- Every email signs in with the same password, on the sign-in page and in `omzero login`.
- Search finds a person by any of their emails.
- An email belongs to one person only: adding one that is someone's primary or secondary email fails with "already belongs to a person" (`409 email_taken`).
- On a profile, **Emails** lists them. The person themself, or anyone with `people:write`, can add one, remove one, or **Make primary**; the old primary email stays as a secondary one. The primary email cannot be removed until another one is primary.
- The server does not send a confirmation message to a new address.
- Passkey and Google sign-in, which run on Keycloak's own pages, match the primary email.

People who existed before v0.2.2 keep their email as the primary one.

## Permissions

| Permission | Allows |
|------------|--------|
| `people:read` | Read the directory, profiles, photos, teams, departments and the org chart. |
| `people:write` | Add people, make and withdraw invite links, edit any profile and its emails, upload photos, create and edit teams and departments, and change their members. |
| `people:admin` | Deactivate and delete people, delete teams and departments. |

Everyone may edit their own profile and emails, apart from department, manager and start date, which need `people:write`. Opening and accepting an invite link needs no sign-in.

## For agents

```sh
omzero people list --q ada
omzero people get 0193a8c4-…
omzero people org-chart
omzero people create --data '{"name": "Lin Example", "email": "lin@example.com", "roles": ["member"]}'
omzero people teams-create --data '{"name": "Platform"}'
omzero people invite lin@example.com --expires-in-days 14   # prints the link
omzero people invite revoke lin@example.com
omzero people emails lin@example.com
omzero people email add lin@example.com --data '{"email": "lin@home.example"}'
omzero people email primary lin@example.com lin@home.example
omzero people email remove lin@home.example lin@example.com
```

`people create` takes a department by name (`"department": "Research"`) or by id (`"department_id": "…"`, which wins when both are sent). Leave it out, or send it blank, for no department; a blank `title` means no job title.

`omzero people create` without a password answers with `invite_link`. The invite page itself calls `people.invite_open` and `people.invite_accept`, which need no sign-in; the wire contract is [contract/people.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/people.md).

The MCP tools have the same names with underscores: `people_list`, `people_get`, `people_teams_create` and so on. The full list is under [Operations](../api/operations.md#people).
