# CRM

CRM keeps track of companies, the people at them, deals and notes. Deals sit on a stage board from New to Customer. People use the app's CRM section, and agents use MCP and `omzero crm`.

The records live in a bundled engine, [Twenty](https://github.com/twentyhq/twenty) (AGPL-3.0), run unmodified from its official image on K3s; nobody signs in to Twenty and nobody sees its own pages. The app, the API, the MCP tools and the CLI all go through the server, which checks permissions. The server calls Twenty's REST API with a workspace API key that only it holds.

## Install, remove and purge

The module is on by default, but nothing runs until an admin installs it. Until then CRM operations answer `503 crm_unavailable`, and `crm.status` answers `{"state": "off"}`. In the app, an admin opens CRM and presses Install CRM. From a terminal:

```sh
omzero crm admin install
omzero crm status        # state: off, installing, ready or unreachable
```

The server checks whether the engine answers at most every few seconds, so `ready` and `unreachable` can lag a few seconds behind. An install, a remove and a purge show at once.

Installing starts one pod with three containers: the Twenty server, its worker and Redis. The first install pulls the images, so it takes as long as the download, and its first start migrates Twenty's database. The engine uses about 1.6 GB of RAM when idle and up to about 2.6 GB while it installs, so plan for about 2.5 GB more RAM on the server. [K3s](../k3s.md#crm) lists every object.

Twenty keeps the records in its own database on the server's PostgreSQL, `<server database>_crm`, and files it writes in the volume `omz-crm-data`. Back up both with the server's database and volumes.

If an install fails, `crm.status` says `unreachable` and the server tries again by itself after 1 minute, then 2, then 5, then every 10 minutes. The server log shows the first failure and each new error. `omzero crm admin install` tries again at once.

The owner of a company or a deal is a person in People, not a Twenty user, so Twenty's own owner fields are not used. The server adds a custom field, `omzOwnerId`, to Twenty's companies and opportunities through Twenty's metadata API. It does so when it installs the engine and checks for it on every pass after that. So an engine installed by an earlier version gets the field within a minute of the update. Custom fields are part of Twenty's free edition.

`omzero crm admin remove` removes the pod and keeps the database and the volume, so installing again brings the records back. Turning the module off, under Settings → Modules or with `omzero api PATCH /api/modules/crm --data '{"enabled": false}'`, hides CRM from the app, MCP and the CLI.

`crm.admin_purge` deletes the CRM for good. The API takes `{"confirm": "crm"}` and refuses anything else with `400 crm_confirm`:

```sh
omzero crm admin purge --data '{"confirm": "crm"}'
```

It removes:

- the pod, its Service and its Secret;
- the volume `omz-crm-data` with the files Twenty wrote;
- the database `<server database>_crm` with every company, person, deal and note, and its role;
- every key the server kept for the CRM: the API key, Twenty's sign-in, `APP_SECRET`, `ENCRYPTION_KEY` and the database password.

Then `crm.status` says `off`, and a new install starts empty. Other modules and the CRM permissions in Access stay. If a purge stops halfway, run it again: it finishes what is left. It drops only a database that the CRM's own role owns; a database of that name owned by someone else stays and the purge answers `409 engine_database_foreign`.

Only one install, remove or purge runs at a time, even while two servers overlap during an update. An install while another change runs starts nothing and answers the state. A remove or a purge stops an install that is running, then goes ahead; while another remove or purge runs, it answers `409 crm_busy`.

## What people see

The CRM section has three tabs: Deals, Companies and People. An admin who opens it before the install sees Install CRM; everyone else sees that an admin has to set it up.

- Deals: a board with one column per stage: New, Screening, Meeting, Proposal and Customer. Each card has a stage picker; pick another stage to move the deal. A deal has a name, an amount in a currency, a close date, a company and a contact person.
- Companies: a name and a web domain.
- People: first and last name, email, phone, job title and their company.
- Notes: a deal, a company or a person shows its notes. Add a note there, or delete one.

Companies and People have a search field. Every record can be created, edited and deleted.

## Records

Fields are snake_case. Ids are Twenty's UUIDs, times are RFC 3339 in UTC.

| Record | Fields |
|--------|--------|
| Company | `id`, `name`, `domain`, `owner_id`, `created_at`, `updated_at` |
| Person | `id`, `first_name`, `last_name`, `email`, `phone`, `job_title`, `company_id`, `created_at`, `updated_at` |
| Deal | `id`, `name`, `stage`, `amount`, `currency`, `close_date`, `company_id`, `person_id`, `owner_id`, `created_at`, `updated_at` |
| Note | `id`, `title`, `body`, `company_id`, `person_id`, `deal_id`, `created_at`, `updated_at` |

- A company needs a `name`, a person a `first_name`, a deal a `name`. A note needs a `body` and exactly one of `company_id`, `person_id` and `deal_id`.
- `stage` is `new`, `screening`, `meeting`, `proposal` or `customer`, and a new deal starts as `new`.
- `amount` is a number in major units, such as `1200.5`. `currency` is a three letter code and defaults to `USD`. `close_date` is `YYYY-MM-DD`.
- `owner_id` is the person in People who owns a company or a deal: an id from `people.list`, or `null` for nobody. It must name a person in People, or the server answers `400 invalid_field` on `owner_id`. Someone who is no longer active stays the owner of what they already own, but nothing new can be given to them.
- An update sends only the fields that change. `null` clears an optional field.

## API operations

All under `/api/v1/crm`:

| Method and path | Operation | Permission |
|-----------------|-----------|------------|
| `GET /companies` | `crm.companies.list` | `crm:read` |
| `POST /companies` | `crm.companies.create` | `crm:write` |
| `GET /companies/{id}` | `crm.companies.get` | `crm:read` |
| `PATCH /companies/{id}` | `crm.companies.update` | `crm:write` |
| `DELETE /companies/{id}` | `crm.companies.delete` | `crm:write` |
| `GET /status` | `crm.status` | `crm:read` |
| `POST /admin/install` | `crm.admin_install` | `crm:admin` |
| `POST /admin/remove` | `crm.admin_remove` | `crm:admin` |
| `POST /admin/purge` | `crm.admin_purge` | `crm:admin` |

People, deals and notes have the same five routes under `/people`, `/deals` and `/notes`, as `crm.people.*`, `crm.deals.*` and `crm.notes.*`.

Lists take `q`, `limit` (1 to 200, default 50) and `cursor`, and answer `{"items": [...], "next_cursor": "..."}`; `next_cursor` is `null` on the last page. Companies also filter by `owner_id`; people by `company_id`; deals by `stage`, `company_id`, `person_id` (the point of contact) and `owner_id`; notes by `company_id`, `person_id` or `deal_id`. A delete answers `204` and removes the record for good. From then on a get of it answers `404`, and no list or search shows it. Its domain or email is free for a new record. A record the engine keeps as deleted, such as one deleted in the engine itself, is gone for OMZ too.

| Status | Code | When |
|--------|------|------|
| 400 | `invalid_field` | A field the engine refuses, such as a phone number it cannot read, or an `owner_id` that names nobody in People; `fields` names it. |
| 400 | `crm_confirm` | `admin_purge` without `confirm: "crm"`. |
| 404 | `not_found` | No record with that id. |
| 409 | `conflict` | A company domain or a person's email that another record already has: both are unique. |
| 409 | `crm_busy` | `admin_remove` or `admin_purge` while another remove or purge runs, or while another server changes the engine during an update. Try again once `crm.status` settles. |
| 409 | `engine_database_foreign` | `admin_purge` found a database named `<server database>_crm` that the CRM's role does not own. It stays; drop it yourself if nothing needs it. |
| 503 | `crm_unavailable` | The engine is not installed, cannot be reached, is busy for a moment or fails on a read or a delete; the server log keeps what the engine said. Also a remove or a purge the cluster refuses. |

Every create, update and delete goes in the audit log as `crm.<kind>.<verb>`, such as `crm.deals.update`, with the target `crm:<kind>:<id>` and the record's name in `data.name`. Install, remove and purge go in as `crm.admin_install`, `crm.admin_remove` and `crm.admin_purge`, with the target `crm`.

## For agents

Every CRM operation is an MCP tool and a command. The tools are `crm_companies_create`, `crm_deals_update`, `crm_admin_install` and so on. The commands are `omzero crm companies create`, `omzero crm deals update`, `omzero crm admin install` and so on. Names come from the operation ids in `/api/openapi.json`.

```sh
omzero crm companies create --data '{"name": "Example Corp", "domain": "example.com"}'
omzero crm people create --data '{"first_name": "Ada", "last_name": "Example", "email": "ada@example.com", "company_id": "…"}'
omzero crm deals create --data '{"name": "Example Corp pilot", "amount": 1200.5, "company_id": "…"}'
omzero crm deals update <id> --data '{"stage": "proposal"}'
omzero crm notes create --data '{"body": "First call went well.", "deal_id": "…"}'
omzero crm deals list --stage proposal
omzero crm deals list --company_id <company id>
omzero crm deals update <id> --data '{"owner_id": "<person id from omzero people list>"}'
omzero crm deals list --owner-id <person id>
omzero crm companies delete <id>
```

## Permissions

| Permission | Allows |
|------------|--------|
| `crm:read` | Read companies, people, deals and notes, and the engine's state. |
| `crm:write` | Create, edit and delete them. |
| `crm:admin` | Install, remove and purge the engine, and its settings. |

Admin includes write, and write includes read.
