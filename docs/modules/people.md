# People

People is the directory: everyone with an account, their profile, teams, departments and who reports to whom.

![The directory](../assets/screens/people-directory.png)

## What it does

- **Directory.** Search by name, title or email, and filter by team, department and manager. Switch between cards and a list.
- **Profiles.** Name, title, department, teams, manager, phone, location, time zone, pronouns, a short bio, a status with an emoji, a start date and a photo. Without a photo, the server draws initials.
- **Org chart.** The tree of active people built from manager links. Expand or collapse a person's reports.
- **Teams and departments.** Each one is a group in Keycloak, so it can carry roles in [Access](access.md). Each can have a description and a lead.
- **Adding people.** Creating a person creates the sign-in account, the profile, the chat account and the vault invite in one step. When the chat or vault step fails, the person is still created and their profile shows the provisioning status.
- **Deactivating people.** Disables sign-in and the bundled service accounts, and hides the person from the directory unless you ask for inactive people.

![Org chart](../assets/screens/people-org-chart.png)

## Permissions

| Permission | Allows |
|------------|--------|
| `people:read` | Read the directory, profiles, photos, teams, departments and the org chart. |
| `people:write` | Add people, edit any profile, upload photos, create and edit teams and departments, and change their members. |
| `people:admin` | Deactivate people, delete teams and departments. |

Everyone may edit their own profile, apart from department, manager and start date, which need `people:write`.

## For agents

```sh
omzero people list --q ada
omzero people get 0193a8c4-…
omzero people org-chart
omzero people create --data '{"name": "Lin Example", "email": "lin@example.com", "roles": ["member"]}'
omzero people teams-create --data '{"name": "Platform"}'
```

`people create` takes a department by name (`"department": "Research"`) or by id (`"department_id": "…"`, which wins when both are sent). Leave it out, or send it blank, for no department; a blank `title` means no job title.

The MCP tools have the same names with underscores: `people_list`, `people_get`, `people_teams_create` and so on. The full list is under [Operations](../api/operations.md#people).
